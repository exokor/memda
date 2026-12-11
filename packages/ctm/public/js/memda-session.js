/* ===================================================================
   MemdaSession — Chat UI for Memda sessions in CTM
   Exposes window.MemdaSession as an IIFE.
   Depends on: escHtml()+toast() (public/js/core/*), DOMPurify, send(), state (index.html)
   =================================================================== */
window.MemdaSession = (function() {
  'use strict';

  var HistoryRequestRegistry = window.MemdaHistoryRequestRegistry;
  if (!HistoryRequestRegistry) {
    throw new Error('MemdaHistoryRequestRegistry must load before MemdaSession');
  }
  var HistoryOperationController = window.MemdaHistoryOperationController;
  if (!HistoryOperationController) {
    throw new Error('MemdaHistoryOperationController must load before MemdaSession');
  }
  var _historyTestControllerByProjection = new WeakMap();

  function sessionRuntimeHelpers() {
    if (!window.MemdaSessionRuntimeHelpers) throw new Error('MemdaSessionRuntimeHelpers must load before this operation');
    return window.MemdaSessionRuntimeHelpers;
  }

  var TRANSCRIPT_ATTACH_DEBOUNCE_MS = 120;
  var TRANSCRIPT_LIVE_ECHO_SKIP_MS = 1500;
  var HISTORY_RETRY_AFTER_MS = 2500;
  var COMPOSER_HEIGHT_STORAGE_KEY = 'ctm.memda.composerHeightPx';
  var SMART_ROUTING_MODE_STORAGE_KEY = 'ctm.memda.smartRoutingMode';
  var SMART_ROUTING_AGENT_STORAGE_KEY = 'ctm.memda.smartRoutingAgentType';
  var COMPOSER_HEIGHT_STEP_PX = 16;
  var COMPOSER_HEIGHT_DEFAULT_PX = 44;
  var COMPOSER_HEIGHT_MIN_PX = 44;
  var COMPOSER_HEIGHT_MAX_PX = 420;
  var MESSAGE_RENDER_SYNC_LIMIT = 60;
  var MESSAGE_RENDER_BATCH_SIZE = 24;
  var MESSAGE_RENDER_FRAME_BUDGET_MS = 8;
  // OpenCode-style history windowing: rehydrate the newest page, lazy-load older on scroll-up.
  // Serving/serializing one page (not the whole multi-MB transcript) is what keeps the rehydrate
  // off the server's main loop. MEMDA_HISTORY_OLDER_SCROLL_PX = how near the top triggers a load.
  var MEMDA_HISTORY_PAGE = 60;
  var MEMDA_HISTORY_OLDER_SCROLL_PX = 240;
  // The render-transition scroll guard must always resolve: rAF is suspended in
  // hidden/occluded pages, so its release carries a timer fallback, and every
  // guard self-expires in case a render path exits without releasing at all.
  var MEMDA_SCROLL_GUARD_RELEASE_FALLBACK_MS = 150;
  var MEMDA_SCROLL_GUARD_MAX_HOLD_MS = 2500;
  var MEMDA_GENERATION_RECONCILE_GRACE_MS = 10000;
  var MEMDA_ACTIVITY_ANNOUNCE_THROTTLE_MS = 2000;
  var MEMDA_STREAM_STALE_MS = 20000;
  var MEMDA_NO_OUTPUT_HEARTBEAT_MS = 20000;
  var MEMDA_STALE_REPOLL_MS = 30000;
  var MEMDA_HISTORY_REQUEST_TIMEOUT_MS = 15000;
  var MEMDA_HISTORY_AUTO_RETRY_MS = 30000;
  var MEMDA_HISTORY_AUTO_RETRY_MAX = 4;
  var MEMDA_CATCHUP_STALL_MS = 60000;
  var MEMDA_CATCHUP_STALL_FRAMES = 3;
  var MEMDA_REPROJECT_REQUEST_TIMEOUT_MS = 30000;
  var MEMDA_CONVERSATION_UPDATE_MIN_MS = 5000;
  // (memda-conv-tail-truth): unify client message identity precedence, close the
  // anonymous-row dedupe bypass, and stop the outbox ghost from spawning its own turn
  // card once a durable twin lands. Read once at module init; every guarded function
  // below early-branches to the pre-fix body when this is false so a flag flip needs no
  // redeploy of logic, only a reload. Default true.
  var CTM_CONV_TAIL_TRUTH_CLIENT = !(typeof window !== 'undefined' && window.CTM_FLAGS && window.CTM_FLAGS.convTailTruth === false);
  if (typeof window !== 'undefined') window.CTM_CONV_TAIL_TRUTH_CLIENT = CTM_CONV_TAIL_TRUTH_CLIENT;

  // PASSIVE telemetry only — this flag never
  // changes ordering behavior, it only gates whether a detected transcript order inversion is
  // reported via the existing repair-metrics beacon. Kill switch only, default ON, same
  // !== false / !== '0' pattern as the neighboring flags above/below.
  function ctmConvOrderTelemetryEnabled() {
    return typeof window === 'undefined'
      || (window.CTM_CONV_ORDER_TELEMETRY !== false && window.CTM_CONV_ORDER_TELEMETRY !== '0');
  }

  // measurement only — this never changes what fn does or returns, it only times it when the apply-span
  // helper (public/js/apply-span.js, loaded before this file) is present and enabled. Gated by
  // its OWN flag (window.CTM_CLIENT_PERF_SPANS !== false, default ON) so the new composer/
  // render span sources can be killed independently of the pre-existing terminal-apply spans,
  // which stay gated only by CTMApplySpan's own window.CTM_APPLY_SPAN flag.
  function _ctmClientPerfSpansEnabled() {
    return typeof window === 'undefined' || window.CTM_CLIENT_PERF_SPANS !== false;
  }
  function _ctmApplySpanMeasure(source, bytes, fn) {
    var api = typeof window !== 'undefined' ? window.CTMApplySpan : null;
    if (!_ctmClientPerfSpansEnabled() || !api || typeof api.measure !== 'function') return fn();
    return api.measure(source, bytes, fn);
  }

  var _cancelConfirmationOpen = false;
  // Monotonic id stamped on the persistent composer textarea the one
  // time per session container it's actually built. captureComposerState /
  // restoreComposerState compare against this to tell "same node, still
  // holding live typing" (skip the restore — it would clobber live text)
  // from "node was genuinely rebuilt, e.g. first render" (restore normally).
  var _memdaComposerEpochSeq = 0;
  var _memdaCommandCatalog = null;
  var _liveActivityScrollSlots = {}; // one pending stick-to-bottom frame per Memda session
  var _memdaCommandCatalogPromise = null;
  var _memdaCommandPickerOpenId = '';
  // Per-session debounce timers + last-persisted text for the DB-backed
  // composer draft. Keyed by session id.
  var _memdaDraftSaveTimers = {};
  var _memdaHistoryRepairCounters = {};
  var _memdaHistoryRepairFlushTimer = 0;
  var _externalInteractionClients = new Map();

  function recordMemdaHistoryRepairMetric(name, count) {
    var allowed = {
      memda_history_audit_flip_total: true,
      memda_history_adopted_island_total: true,
      memda_history_prepend_novisible_total: true,
      memda_history_scrollback_dropped_total: true,
      memda_history_jump_present_click_total: true,
      memda_conv_order_inversion_total: true,
    };
    if (!allowed[name]) return;
    _memdaHistoryRepairCounters[name] = Number(_memdaHistoryRepairCounters[name] || 0)
      + Math.max(1, Number(count) || 1);
    if (_memdaHistoryRepairFlushTimer) return;
    _memdaHistoryRepairFlushTimer = setTimeout(function() {
      _memdaHistoryRepairFlushTimer = 0;
      var counters = _memdaHistoryRepairCounters;
      _memdaHistoryRepairCounters = {};
      send({ type: 'memda-history-repair-metrics', counters: counters });
    }, 250);
  }

  // pure — no side effects, no behavior change.
  // Compares ADJACENT pairs: orderKey/order_key (string) else historyIndex (numeric) when
  // both sides carry one; a live-stamped row after a durable-keyless row (historyRowUuid)
  // also counts. No fallback to timestamps. Returns the number of adjacent inversions found.
  function countTranscriptOrderInversions(messages) {
    if (!Array.isArray(messages) || messages.length < 2) return 0;
    var inversions = 0;
    for (var i = 1; i < messages.length; i++) {
      var left = messages[i - 1];
      var right = messages[i];
      if (!left || !right) continue;
      var leftOrderKey = left.orderKey != null ? left.orderKey : left.order_key;
      var rightOrderKey = right.orderKey != null ? right.orderKey : right.order_key;
      if (leftOrderKey != null && leftOrderKey !== '' && rightOrderKey != null && rightOrderKey !== '') {
        if (String(leftOrderKey) > String(rightOrderKey)) inversions++;
        continue;
      }
      var leftIndex = Number(left.historyIndex);
      var rightIndex = Number(right.historyIndex);
      if (Number.isFinite(leftIndex) && Number.isFinite(rightIndex)) {
        if (leftIndex > rightIndex) inversions++;
      } else if (Number.isFinite(Number(left._liveArrivalSeq)) && !sessionRuntimeHelpers().isDurableTranscriptRow(left)
          && sessionRuntimeHelpers().isDurableTranscriptRow(right)) inversions++;
    }
    return inversions;
  }

  // at most one beacon-eligible increment per apply — the caller passes the WHOLE
  // apply's inversion count in a single call (never once per inversion pair). The existing
  // 250ms flush timer in recordMemdaHistoryRepairMetric further coalesces multiple applies
  // within the same tick into a single outbound beacon, same as every other counter above.
  function reportTranscriptOrderInversionsIfAny(messages) {
    if (!ctmConvOrderTelemetryEnabled()) return 0;
    var inversions = countTranscriptOrderInversions(messages);
    if (inversions > 0) recordMemdaHistoryRepairMetric('memda_conv_order_inversion_total', inversions);
    return inversions;
  }

  // the single client
  // ordering authority. Kill switch only, default ON, same !== false / !== '0' pattern as
  // the neighboring flags; OFF restores the exact behavior (historyIndex-only
  // canonical sort, timestamp-bisected ghosts, no live stamping, no forced repair).
  function ctmConvOrderAuthorityClientEnabled() {
    return typeof window === 'undefined'
      || (window.CTM_CONV_ORDER_AUTHORITY_CLIENT !== false && window.CTM_CONV_ORDER_AUTHORITY_CLIENT !== '0');
  }

  // module-scope monotonic arrival counter for live-stamped rows. One counter
  // (not one per session object) — every entry point that can stamp a live row for the SAME
  // session must draw from the SAME sequence or live-vs-live arrival order breaks; a single
  // monotonic counter is trivially per-session monotonic too. ws._liveSeq mirrors the last
  // stamp drawn for that session purely for observability.
  var _transcriptLiveArrivalSeq = 0, memdaLiveResponseWithoutTurnId = 0;

  function durableTranscriptOrderKeyOf(msg) {
    if (!msg) return null;
    var key = msg.orderKey != null && msg.orderKey !== '' ? msg.orderKey : msg.order_key;
    return typeof key === 'string' && key.charAt(0) === '0' ? key : null;
  }
  // the ONE ordering key projection. Durable server key verbatim ('0:…' bucket),
  // else the live-stamp bucket ('1:…', lexically after every '0:…'), else null — callers
  // must fall back to compareTranscriptOrder (comparator-based contract), never timestamps.
  function transcriptOrderValue(msg) {
    var durable = durableTranscriptOrderKeyOf(msg);
    if (durable != null) return durable;
    var liveSeq = msg ? Number(msg._liveArrivalSeq) : NaN;
    if (Number.isFinite(liveSeq)) return '1:' + String(liveSeq).padStart(12, '0');
    return null;
  }

  // THE transcript comparator. (i) both durable orderKey -> lexical; (ii) both
  // finite historyIndex -> numeric; (iii) durable-and-not-live (isDurableTranscriptRow, minus
  // live-stamped) vs live -> durable first; (iv) live vs live -> ordinal; (v) else -> 0 (stable).
  function compareTranscriptOrder(a, b) {
    a = a || {};
    b = b || {};
    var aKey = durableTranscriptOrderKeyOf(a);
    var bKey = durableTranscriptOrderKeyOf(b);
    if (aKey != null && bKey != null) return aKey < bKey ? -1 : (aKey > bKey ? 1 : 0);
    var aIndex = Number(a.historyIndex);
    var bIndex = Number(b.historyIndex);
    var aHasIndex = Number.isFinite(aIndex);
    var bHasIndex = Number.isFinite(bIndex);
    if (aHasIndex && bHasIndex) return aIndex - bIndex;
    var aLiveSeq = Number(a._liveArrivalSeq);
    var bLiveSeq = Number(b._liveArrivalSeq);
    var aLive = Number.isFinite(aLiveSeq);
    var bLive = Number.isFinite(bLiveSeq);
    // "Durable" excludes live-stamped rows so the guards below stay disjoint per side, else cmp(a,b)/cmp(b,a) could both return the same sign.
    var aDurable = sessionRuntimeHelpers().isDurableTranscriptRow(a) && !aLive;
    var bDurable = sessionRuntimeHelpers().isDurableTranscriptRow(b) && !bLive;
    if (aDurable && !bDurable && bLive) return -1;
    if (bDurable && !aDurable && aLive) return 1;
    if (aLive && bLive && !aDurable && !bDurable) return aLiveSeq - bLiveSeq;
    return 0;
  }

  // (client half): stamp a live WS-origin transcript row so it has a defined place
  // in the order (after every durable row, in arrival order among live rows). Idempotent; a
  // row that already carries a durable key/index never gets a live stamp.
  function stampLiveTranscriptRow(ws, msg) {
    if (!msg || typeof msg !== 'object') return msg;
    if (!ctmConvOrderAuthorityClientEnabled()) return msg;
    if (durableTranscriptOrderKeyOf(msg) != null || Number.isFinite(Number(msg.historyIndex))) return msg;
    if (Number.isFinite(Number(msg._liveArrivalSeq))) return msg;
    var seq = ++_transcriptLiveArrivalSeq;
    if (ws) ws._liveSeq = seq;
    msg._liveArrivalSeq = seq;
    msg._liveProvisional = true;
    return msg;
  }

  // once a row is proven durable (a history/echo twin supplied an orderKey or
  // historyIndex), its provisional live markers are dropped — the durable key is now its
  // only ordering identity.
  function dropLiveProvisionalTranscriptMarkers(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg._liveProvisional !== undefined) delete msg._liveProvisional;
    if (msg._liveArrivalSeq !== undefined) delete msg._liveArrivalSeq;
  }

  // (the identity-merge extension — NOT a parallel merge): after
  // mergeHistoryLifecycleItems has picked the surviving object for an id (existing
  // shouldReplaceHistoryLifecycleItem verdict, unchanged), reconcile ordering identity across
  // the twins: a surviving live row inherits the durable twin's key/index in place, and any
  // row that now has a durable position drops its provisional markers.
  function reconcileTranscriptOrderIdentity(selected, other) {
    if (!ctmConvOrderAuthorityClientEnabled() || !selected || typeof selected !== 'object') return;
    if (other && typeof other === 'object' && other !== selected
        && durableTranscriptOrderKeyOf(selected) == null
        && !Number.isFinite(Number(selected.historyIndex))) {
      var otherKey = durableTranscriptOrderKeyOf(other);
      if (otherKey != null) selected.orderKey = otherKey;
      if (Number.isFinite(Number(other.historyIndex))) selected.historyIndex = Number(other.historyIndex);
      if (selected.messageIndex == null && Number.isFinite(Number(other.messageIndex))) {
        selected.messageIndex = Number(other.messageIndex);
      }
    }
    if (durableTranscriptOrderKeyOf(selected) != null || Number.isFinite(Number(selected.historyIndex))) {
      dropLiveProvisionalTranscriptMarkers(selected);
    }
  }

  // THE funnel — the only writer of transcript ordering for
  // ws.messages/ws.auditMessages. Thin: it routes THROUGH the existing guards
  // (replace funnel, identity, watermark, durable floor) — the
  // page kinds run AFTER those guards produced the arrays and only enforce/repair order.
  // 'live-append': stamp + push at the tail (live insertion point).
  //   'page-splice'          : history page landed (append/newer/around/prepend merge) — the
  //                            canonical sort already ran with compareTranscriptOrder; verify.
  // 'replace-authoritative': existing replace funnel ran; verify the same way.
  // Post-condition (every kind): countTranscriptOrderInversions (unchanged) == 0 on
  // the visible list; violation -> beacon memda_conv_order_inversion_total (existing
  // lane) AND ONE forced stable re-sort with compareTranscriptOrder — bounded to a single
  // repair per apply (no loop: the re-sort is not re-verified into another repair).
  function upsertTranscriptMessageByIdentity(messages, message, source) {
    return sessionRuntimeHelpers().upsertMessageByIdentity(messages, message, {
      identityOf: historyLifecycleItemId,
      shouldUseIncoming: function(existing, incoming) {
        var existingSource = existing && existing._liveProvisional ? 'live' : 'snapshot';
        return shouldReplaceHistoryLifecycleItem(existing, incoming,
          { sourceRank: historyLifecycleItemSourceRank(existingSource) },
          { sourceRank: historyLifecycleItemSourceRank(source || 'live') });
      },
      equivalentIndex: sessionRuntimeHelpers().promptTwinIndex,
      reconcile: reconcileTranscriptOrderIdentity,
    });
  }

  function applyTranscriptMutation(ws, mutation) {
    if (!ws || !mutation) return null;
    var kind = String(mutation.kind || '');
    var message = mutation.message || null;
    if (kind === 'live-append' && message) {
      stampLiveTranscriptRow(ws, message);
      if (!Array.isArray(ws.messages)) ws.messages = [];
      if (ctmConvOrderAuthorityClientEnabled()) {
        message = upsertTranscriptMessageByIdentity(ws.messages, message, 'live').message;
      } else {
        ws.messages.push(message);
      }
      if (mutation.mirrorToAudit !== false) mirrorMessageToAudit(ws, message);
    }
    if (!ctmConvOrderAuthorityClientEnabled()) {
      // Kill switch OFF = behavior: page applies keep passive telemetry,
      // live appends stay silent, and no repair runs.
      if (kind !== 'live-append') reportTranscriptOrderInversionsIfAny(ws.messages);
      return message;
    }
    var inversions = reportTranscriptOrderInversionsIfAny(ws.messages);
    if (inversions > 0) {
      ws._convOrderForcedRepairTotal = Number(ws._convOrderForcedRepairTotal || 0) + 1;
      if (Array.isArray(ws.messages)) ws.messages.sort(compareTranscriptOrder);
      if (Array.isArray(ws.auditMessages) && ws.auditMessages !== ws.messages) {
        ws.auditMessages.sort(compareTranscriptOrder);
      }
    }
    return message;
  }

  // copy-through: a live WS frame
  // now carries the server's turnId + provisional '1:' orderKey — copy them onto the row the
  // client builds from it, so pairing (turnIdentityOf) and ordering (comparator)
  // use the server-assigned identity instead of client-derived fallbacks. Add-only: absent
  // fields leave the row exactly as before.
  function adoptServerOrderStamp(row, frame) {
    if (!row || !frame || !ctmConvOrderAuthorityClientEnabled()) return row;
    if (frame.turnId && typeof frame.turnId === 'string') {
      if (!row.metadata || typeof row.metadata !== 'object') row.metadata = {};
      if (!row.metadata.turnId) row.metadata.turnId = frame.turnId;
    }
    // A PROVISIONAL ('1:'-bucket) frame key is deliberately NOT copied onto the row:
    // durableTranscriptOrderKeyOf would treat it as durable, so the identity reconcile
    // would never let the real '0:' key replace it when the durable twin lands.
    // client live stamp already orders the row correctly (after all durable rows, in
    // arrival order); only a genuinely durable server key is worth adopting.
    if (typeof frame.orderKey === 'string' && frame.orderKey !== ''
        && frame.orderKeyProvisional !== true && frame.orderKey.charAt(0) !== '1'
        && row.orderKey == null && row.order_key == null) {
      row.orderKey = frame.orderKey;
    }
    return row;
  }

  function loadSavedComposerHeight() {
    try {
      var raw = window.localStorage && window.localStorage.getItem(COMPOSER_HEIGHT_STORAGE_KEY);
      var value = raw == null ? NaN : Number(raw);
      return isFinite(value) && value > 0 ? value : null;
    } catch (_) {
      return null;
    }
  }

  function saveComposerHeight(height) {
    try {
      if (!window.localStorage) return;
      window.localStorage.setItem(COMPOSER_HEIGHT_STORAGE_KEY, String(Math.round(height)));
    } catch (_) {}
  }

  function clearSavedComposerHeight() {
    try {
      if (window.localStorage) window.localStorage.removeItem(COMPOSER_HEIGHT_STORAGE_KEY);
    } catch (_) {}
  }

  var SMART_ROUTING_MODES = [
    {
      mode: 'models',
      label: 'Models in this session',
      shortLabel: 'Auto Models',
      providerLabel: 'Auto',
      description: 'Pick the best model for this Memda session.',
      implemented: true
    },
    {
      mode: 'agents',
      label: 'Agents in this session',
      shortLabel: 'Auto Agents',
      providerLabel: 'Auto',
      description: 'Coming soon: keep this session and choose the best coding-agent path. Today this keeps model auto-routing active.',
      statusLabel: 'Soon',
      implemented: false
    },
    {
      mode: 'mixed',
      label: 'Models plus agents',
      shortLabel: 'Auto Mixed',
      providerLabel: 'Auto',
      description: 'Coming soon: choose both model and coding-agent path inside this session. Today this keeps model auto-routing active.',
      statusLabel: 'Soon',
      implemented: false
    },
    {
      mode: 'manager',
      label: 'Manager of active sessions',
      shortLabel: 'Auto Manager',
      providerLabel: 'Manager',
      description: 'Route each prompt to the best active CTM session.',
      implemented: true
    }
  ];

  function normalizeSmartRoutingMode(value) {
    var raw = String(value || '').trim().toLowerCase().replace(/_/g, '-');
    if (raw === 'option4' || raw === 'option-4' || raw === 'session-manager') return 'manager';
    if (raw === 'option3' || raw === 'option-3' || raw === 'mix') return 'mixed';
    if (raw === 'option2' || raw === 'option-2' || raw === 'agent') return 'agents';
    for (var i = 0; i < SMART_ROUTING_MODES.length; i++) {
      if (SMART_ROUTING_MODES[i].mode === raw) return raw;
    }
    return 'models';
  }

  function normalizeSmartRoutingAgent(value) {
    var raw = String(value || '').trim().toLowerCase();
    if (raw === 'memda') return 'memda';
    if (raw === 'codex' || raw === 'claude') return raw;
    return '';
  }

  function smartRoutingOption(mode) {
    var normalized = normalizeSmartRoutingMode(mode);
    for (var i = 0; i < SMART_ROUTING_MODES.length; i++) {
      if (SMART_ROUTING_MODES[i].mode === normalized) return SMART_ROUTING_MODES[i];
    }
    return SMART_ROUTING_MODES[0];
  }

  function loadSavedSmartRoutingMode() {
    try {
      return normalizeSmartRoutingMode(window.localStorage && window.localStorage.getItem(SMART_ROUTING_MODE_STORAGE_KEY));
    } catch (_) {
      return 'models';
    }
  }

  function loadSavedSmartRoutingAgent() {
    try {
      return normalizeSmartRoutingAgent(window.localStorage && window.localStorage.getItem(SMART_ROUTING_AGENT_STORAGE_KEY));
    } catch (_) {
      return '';
    }
  }

  function saveSmartRoutingPrefs(ws) {
    try {
      if (!window.localStorage || !ws) return;
      window.localStorage.setItem(SMART_ROUTING_MODE_STORAGE_KEY, normalizeSmartRoutingMode(ws.smartRoutingMode));
      window.localStorage.setItem(SMART_ROUTING_AGENT_STORAGE_KEY, normalizeSmartRoutingAgent(ws.smartRoutingAgentType));
    } catch (_) {}
  }

  // ---------- state helper ----------
  function initialModelFromSession(s) {
    var meta = (s && s.meta) || {};
    var model = normalizeSessionModelId(meta.model_id || meta.model || '');
    return {
      model: model,
      registryId: meta.model_registry_id || meta.modelRegistryId || '',
      providerType: meta.model_provider || '',
      provider: meta.model_provider ? providerLabel(meta.model_provider) : '',
      pinned: meta.model_pinned === true || meta.modelPinned === true,
      reasoningEffort: meta.reasoning_effort || meta.reasoningEffort || null,
    };
  }

  function smartRoutingPrefsFromSession(s) {
    var meta = (s && s.meta) || {};
    var rawMode = meta.smart_routing_mode || meta.smartRoutingMode || s?.smart_routing_mode || s?.smartRoutingMode || '';
    var rawAgent = meta.smart_routing_agent_filter || meta.smartRoutingAgentFilter || s?.smart_routing_agent_filter || s?.smartRoutingAgentFilter || '';
    return {
      hasServerMode: !!rawMode,
      mode: rawMode ? normalizeSmartRoutingMode(rawMode) : loadSavedSmartRoutingMode(),
      agentType: normalizeSmartRoutingAgent(rawAgent || loadSavedSmartRoutingAgent())
    };
  }

  function surfacePreferenceFromSession(s) {
    // Page-scoped navigation intent (the `view=` hash param) outranks the stored surface.
    if (window.getSessionNavigationView?.() === 'conversation') return 'conv';
    var meta = (s && s.meta) || {};
    var surface = String(meta.surfacePreference || meta.surface_preference || s?.surfacePreference || s?.surface_preference || '').trim().toLowerCase();
    return surface === 'conv' ? 'conv' : 'web';
  }

  function getState(id) {
    var s = state.sessions.get(id);
    if (!s) return null;
    var initialModel = initialModelFromSession(s);
    var routingPrefs = smartRoutingPrefsFromSession(s);
    if (!s.memdaState) {
      s.memdaState = {
        messages: [],
        auditMessages: [],
        diagnosticMessages: [],
        contextMessages: [],
        diagnosticContextMessages: [],
        _durableHistoryRows: [],
        _histLoadedRanges: [],
        _histHasNewer: false,
        _histNewerCursor: null,
        _followLive: true,
        _liveUnreadCount: 0,
        _initialHistoryViewportSettled: false,
        historyParentAdoptionEnabled: true,
        _historyInvalidVerdictCount: 0,
        _historyReprojectPending: false,
        historyRepairState: '',
        historyView: 'branch',
        surfaceView: surfacePreferenceFromSession(s),
        detailsOpen: false,
        historyCounts: null,
        isGenerating: false,
        totalCost: 0,
        totalTokens: 0,
        usage: null,
        messageCount: 0,
        selectedModel: initialModel.model,
        selectedModelRegistryId: initialModel.registryId,
        selectedModelLabel: '',
        selectedModelProviderType: initialModel.providerType,
        selectedModelProvider: initialModel.provider,
        selectedReasoningEffort: initialModel.reasoningEffort,
        smartRoutingMode: routingPrefs.mode,
        smartRoutingAgentType: routingPrefs.agentType,
        _currentAssistant: null,
        _modelHydrated: true,
        _modelManual: !!initialModel.pinned,
        promptNavIdx: -1,
        promptEntries: null,
        promptCount: 0,
        promptPurgeUi: Object.create(null),
        promptPurgeUiEpoch: 0,
        turnResponsesCollapsed: false,
        // Per-prompt collapse state: promptKey -> 'open'|'closed'.
        // Only manual choices are stored here; anything absent falls back to
        // the auto rule (latest prompt open, everything else closed) resolved
        // by resolvePromptCollapse() at render time. Lazily hydrated from
        // localStorage per-key the first time each prompt renders.
        promptCollapse: {},
        inputHistory: [],
        inputHistoryIdx: -1,
        inputDraft: '',
        composerDraft: {
          value: '',
          selectionStart: 0,
          selectionEnd: 0,
          focused: false,
          updatedAt: 0
        },
        inputAttachments: [],
        queueState: null,
        workState: null,
        _terminalPermissionOutcomes: [],
        goalProjection: null,
        workDrawerOpen: false,
        isQueueingMessage: false,
        composerPreviewOpen: false,
        isPreparingLocation: false,
        historyStatus: s.needsAttach ? 'loading' : (s._memdaHistoryLoaded ? 'loaded' : 'idle'),
        historyRequestedAt: s._memdaHistoryRequestedAt || 0,
        historyLoadedAt: s._memdaHistoryLoadedAt || 0,
        historyLoadReason: '',
        historyError: '',
        _lastAppliedEventAt: 0,
        _streamStale: false,
        _viewBehindSeconds: 0,
        _nextStalePollAt: 0,
        _lastConversationUpdatePollAt: 0,
        _requestDeadlines: Object.create(null),
        composerHeightPx: loadSavedComposerHeight(),
        editingMessageIndex: -1,
        headUuid: '',
        _branchHistoryLoaded: false,
        _durableHistoryWatermark: 0
      };
      // re-seed a reload-persisted draft over the
      // fresh default above; mechanism + rationale live in index.html __ctmSeedRestoredComposerDraft.
      if (typeof window !== 'undefined' && typeof window.__ctmSeedRestoredComposerDraft === 'function') window.__ctmSeedRestoredComposerDraft(s, id);
    } else if (!s.memdaState._modelHydrated) {
      s.memdaState.selectedModel = s.memdaState.selectedModel || initialModel.model;
      s.memdaState.selectedModelRegistryId = s.memdaState.selectedModelRegistryId || initialModel.registryId;
      s.memdaState.selectedModelProviderType = s.memdaState.selectedModelProviderType || initialModel.providerType;
      s.memdaState.selectedModelProvider = s.memdaState.selectedModelProvider || initialModel.provider;
      s.memdaState._modelHydrated = true;
    } else if (initialModel.model && !s.memdaState.selectedModel && !s.memdaState._modelManual) {
      s.memdaState.selectedModel = initialModel.model;
      s.memdaState.selectedModelRegistryId = s.memdaState.selectedModelRegistryId || initialModel.registryId;
      s.memdaState.selectedModelProviderType = s.memdaState.selectedModelProviderType || initialModel.providerType;
      s.memdaState.selectedModelProvider = s.memdaState.selectedModelProvider || initialModel.provider;
    }
    if (typeof s.memdaState.promptNavIdx !== 'number') s.memdaState.promptNavIdx = -1;
    if (!s.memdaState.promptPurgeUi || typeof s.memdaState.promptPurgeUi !== 'object') {
      s.memdaState.promptPurgeUi = Object.create(null);
    }
    if (typeof s.memdaState.promptPurgeUiEpoch !== 'number') s.memdaState.promptPurgeUiEpoch = 0;
    if (typeof s.memdaState.turnResponsesCollapsed !== 'boolean') s.memdaState.turnResponsesCollapsed = false;
    if (!s.memdaState.promptCollapse || typeof s.memdaState.promptCollapse !== 'object') s.memdaState.promptCollapse = {};
    if (!Array.isArray(s.memdaState.inputHistory)) s.memdaState.inputHistory = [];
    if (typeof s.memdaState.inputHistoryIdx !== 'number') s.memdaState.inputHistoryIdx = -1;
    if (typeof s.memdaState.inputDraft !== 'string') s.memdaState.inputDraft = '';
    if (!s.memdaState.composerDraft || typeof s.memdaState.composerDraft !== 'object') {
      s.memdaState.composerDraft = { value: '', selectionStart: 0, selectionEnd: 0, focused: false, updatedAt: 0 };
    }
    if (typeof s.memdaState.composerDraft.value !== 'string') s.memdaState.composerDraft.value = '';
    if (typeof s.memdaState.composerDraft.selectionStart !== 'number') s.memdaState.composerDraft.selectionStart = 0;
    if (typeof s.memdaState.composerDraft.selectionEnd !== 'number') s.memdaState.composerDraft.selectionEnd = s.memdaState.composerDraft.selectionStart;
    if (typeof s.memdaState.composerDraft.focused !== 'boolean') s.memdaState.composerDraft.focused = false;
    if (typeof s.memdaState.composerDraft.updatedAt !== 'number') s.memdaState.composerDraft.updatedAt = 0;
    if (!Array.isArray(s.memdaState.inputAttachments)) s.memdaState.inputAttachments = [];
    if (typeof s.memdaState.isQueueingMessage !== 'boolean') s.memdaState.isQueueingMessage = false;
    if (s.memdaState.queueState && typeof s.memdaState.queueState !== 'object') s.memdaState.queueState = null;
    if (s.memdaState.workState && typeof s.memdaState.workState !== 'object') s.memdaState.workState = null;
    if (!Array.isArray(s.memdaState._terminalPermissionOutcomes)) s.memdaState._terminalPermissionOutcomes = [];
    if (s.memdaState.goalProjection && typeof s.memdaState.goalProjection !== 'object') s.memdaState.goalProjection = null;
    if (typeof s.memdaState.workDrawerOpen !== 'boolean') s.memdaState.workDrawerOpen = false;
    if (typeof s.memdaState.editingMessageIndex !== 'number') s.memdaState.editingMessageIndex = -1;
    if (typeof s.memdaState.headUuid !== 'string') s.memdaState.headUuid = '';
    if (typeof s.memdaState.headFrozen !== 'boolean') s.memdaState.headFrozen = false;
    if (!Array.isArray(s.memdaState.auditMessages)) s.memdaState.auditMessages = [];
    if (!Array.isArray(s.memdaState.diagnosticMessages)) s.memdaState.diagnosticMessages = [];
    if (!Array.isArray(s.memdaState.contextMessages)) s.memdaState.contextMessages = [];
    if (!Array.isArray(s.memdaState.diagnosticContextMessages)) s.memdaState.diagnosticContextMessages = [];
    if (typeof s.memdaState._canonicalDiagnosticsEpoch !== 'number') s.memdaState._canonicalDiagnosticsEpoch = 0;
    if (!s.memdaState._canonicalDiagnosticsResource || typeof s.memdaState._canonicalDiagnosticsResource !== 'object') {
      s.memdaState._canonicalDiagnosticsResource = {
        status: s.memdaState._canonicalDiagnosticsLoaded ? 'ready' : 'idle',
        epoch: s.memdaState._canonicalDiagnosticsEpoch,
        error: '',
        promise: s.memdaState._canonicalDiagnosticsPromise || null,
      };
    }
    if (!Array.isArray(s.memdaState._durableHistoryRows)) s.memdaState._durableHistoryRows = [];
    if (typeof s.memdaState._historyOrderingEpoch !== 'number') s.memdaState._historyOrderingEpoch = 0;
    // -1 is the "no recovery yet" sentinel, not 0 -- a real
    // `resume.projectionEpoch: 0` (an invalid/unprojected session) is a value the
    // === epoch dedupe latch below must be able to distinguish from "never recovered".
    if (typeof s.memdaState._historyExpiredRecoveryEpoch !== 'number') s.memdaState._historyExpiredRecoveryEpoch = -1;
    var projectedSurface = surfacePreferenceFromSession(s);
    if (projectedSurface !== s.memdaState.surfaceView) s.memdaState.surfaceView = projectedSurface;
    if (s.memdaState.surfaceView !== 'conv') s.memdaState.surfaceView = 'web';
    if (typeof s.memdaState.detailsOpen !== 'boolean') s.memdaState.detailsOpen = false;
    if (['audit', 'branch', 'context', 'lineage'].indexOf(s.memdaState.historyView) < 0) s.memdaState.historyView = 'branch';
    if (typeof s.memdaState._branchHistoryLoaded !== 'boolean') s.memdaState._branchHistoryLoaded = false;
    if (typeof s.memdaState._durableHistoryWatermark !== 'number') s.memdaState._durableHistoryWatermark = 0;
    if (typeof s.memdaState.composerPreviewOpen !== 'boolean') s.memdaState.composerPreviewOpen = false;
    if (typeof s.memdaState.isPreparingLocation !== 'boolean') s.memdaState.isPreparingLocation = false;
    if (!s.memdaState.historyStatus) {
      s.memdaState.historyStatus = s.needsAttach ? 'loading' : (s._memdaHistoryLoaded ? 'loaded' : 'idle');
    }
    if (typeof s.memdaState.historyRequestedAt !== 'number') s.memdaState.historyRequestedAt = s._memdaHistoryRequestedAt || 0;
    if (typeof s.memdaState.historyLoadedAt !== 'number') s.memdaState.historyLoadedAt = s._memdaHistoryLoadedAt || 0;
    if (typeof s.memdaState.historyLoadReason !== 'string') s.memdaState.historyLoadReason = '';
    if (typeof s.memdaState.historyError !== 'string') s.memdaState.historyError = '';
    if (typeof s.memdaState._lastAppliedEventAt !== 'number') s.memdaState._lastAppliedEventAt = 0;
    if (typeof s.memdaState._streamStale !== 'boolean') s.memdaState._streamStale = false;
    if (typeof s.memdaState._viewBehindSeconds !== 'number') s.memdaState._viewBehindSeconds = 0;
    if (typeof s.memdaState._nextStalePollAt !== 'number') s.memdaState._nextStalePollAt = 0;
    if (typeof s.memdaState._lastConversationUpdatePollAt !== 'number') s.memdaState._lastConversationUpdatePollAt = 0;
    if (!s.memdaState._requestDeadlines || typeof s.memdaState._requestDeadlines !== 'object') {
      s.memdaState._requestDeadlines = Object.create(null);
    }
    if (typeof s.memdaState.selectedModelRegistryId !== 'string') s.memdaState.selectedModelRegistryId = '';
    if (typeof s.memdaState.selectedModelProviderType !== 'string') s.memdaState.selectedModelProviderType = '';
    if (typeof s.memdaState.selectedReasoningEffort !== 'string') s.memdaState.selectedReasoningEffort = null;
    s.memdaState.smartRoutingMode = routingPrefs.hasServerMode
      ? routingPrefs.mode
      : normalizeSmartRoutingMode(s.memdaState.smartRoutingMode || routingPrefs.mode);
    s.memdaState.smartRoutingAgentType = routingPrefs.hasServerMode
      ? routingPrefs.agentType
      : normalizeSmartRoutingAgent(s.memdaState.smartRoutingAgentType || routingPrefs.agentType);
    if ((s.meta && (s.meta.model_pinned === true || s.meta.modelPinned === true)) && s.memdaState.selectedModel) {
      s.memdaState._modelManual = true;
    }
    if (s.memdaState.composerHeightPx != null && (!isFinite(Number(s.memdaState.composerHeightPx)) || Number(s.memdaState.composerHeightPx) <= 0)) {
      s.memdaState.composerHeightPx = null;
    }
    ensureHistoryOperationController(id, s.memdaState);
    return s.memdaState;
  }

  function memdaBranchSessionId(id) {
    var s = state.sessions.get(id);
    var meta = (s && s.meta) || {};
    return meta.chatSessionId
      || meta.chat_session_id
      || meta.agentSessionId
      || meta.agent_session_id
      || meta.memdaChatSessionId
      || meta.memda_chat_session_id
      // LAST resort only: every server-provided id above wins (server/parts/44-session-payload.js
      // sets chatSessionId/agentSessionId from the stored session, which carries a carried legacy
      // id verbatim). This client file is a plain boot script with no module loader, so it cannot
      // read packages/shared/session-id.js; the literal is allow-listed in tools/session-prefix-lint.js.
      || ('memda-' + id);
  }

  function cloneJsonSafe(value, fallback) {
    if (value == null) return fallback;
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (_) {
      return fallback;
    }
  }

  // Branch snapshots are persisted/transmitted as JSON, so they must not carry
  // base64 image payloads: a single screenshot can be hundreds of KB, and a
  // snapshot serializes the whole conversation across every branch version.
  // Strip the heavy `data` field and keep only the lightweight reference fields
  // — the renderer displays from `url` (renderAttachmentStrip) and the server
  // rehydrates the base64 from disk by path/url/filename on resend
  // (_hydrateMemdaAttachment). The image lives in the images dir regardless.
  var BRANCH_ATTACHMENT_REF_FIELDS = [
    'type', 'name', 'filename', 'label', 'url', 'path', 'file_path', 'id',
    'mediaType', 'mimeType', 'imageWidth', 'imageHeight',
    'originalWidth', 'originalHeight', 'resizedForProvider'
  ];

  function branchSafeAttachments(attachments) {
    return (Array.isArray(attachments) ? attachments : []).map(function(att) {
      if (!att || typeof att !== 'object') return att;
      var out = {};
      BRANCH_ATTACHMENT_REF_FIELDS.forEach(function(key) {
        if (att[key] != null) out[key] = att[key];
      });
      return out;
    });
  }

  function normalizeBranchMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    var role = String(msg.role || '').trim();
    if (!role) return null;
    var content = msg.content != null ? msg.content : msg.text;
    var out = {
      role: role,
      content: typeof content === 'string' ? content : String(content || ''),
      timestamp: msg.timestamp || msg.created_at || msg.createdAt || Date.now()
    };
    var durableId = msg.id || msg.message_id || msg.messageId || '';
    if (durableId) out.id = String(durableId);
    var model = msg.model_id || msg.model || '';
    if (model) out.model = model;
    var latency = msg.latency_ms != null ? msg.latency_ms : msg.latencyMs;
    if (latency != null) out.latency_ms = latency;
    if (Array.isArray(msg.toolCalls)) out.toolCalls = cloneJsonSafe(msg.toolCalls, []);
    else if (Array.isArray(msg.tool_calls)) out.toolCalls = cloneJsonSafe(msg.tool_calls, []);
    if (Array.isArray(msg.attachments)) out.attachments = branchSafeAttachments(msg.attachments);
    if (msg.metadata) out.metadata = cloneJsonSafe(msg.metadata, msg.metadata);
    if (msg.liveActivity) out.liveActivity = true;
    if (msg.agentLabel) out.agentLabel = msg.agentLabel;
    // Preserve the append-only tree edges so clones/snapshots keep them for the
    // parentUuid projection (harmless when absent).
    if (msg.uuid) out.uuid = msg.uuid;
    if (msg.historyRowUuid) out.historyRowUuid = String(msg.historyRowUuid);
    if (msg.parentUuid != null) out.parentUuid = msg.parentUuid;
    if (Object.prototype.hasOwnProperty.call(msg, 'displayParentUuid')) {
      out.displayParentUuid = msg.displayParentUuid;
    }
    return out;
  }

  function cloneBranchMessage(msg) {
    return normalizeBranchMessage(msg) || {
      role: '',
      content: '',
      timestamp: Date.now()
    };
  }

  function branchMessageTimestampMs(msg) {
    if (!msg) return 0;
    var value = msg.timestamp || msg.created_at || msg.createdAt || 0;
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    var parsed = Date.parse(String(value || ''));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function compareBranchMessageOrder(aUuid, bUuid, nodes, order) {
    var a = nodes[aUuid] || {};
    var b = nodes[bUuid] || {};
    var aOrderKey = String(a.orderKey || a.order_key || '');
    var bOrderKey = String(b.orderKey || b.order_key || '');
    if (aOrderKey && bOrderKey && aOrderKey !== bOrderKey) {
      return aOrderKey < bOrderKey ? -1 : 1;
    }
    var aHistoryIndex = Number(a.historyIndex);
    var bHistoryIndex = Number(b.historyIndex);
    if (Number.isFinite(aHistoryIndex) && Number.isFinite(bHistoryIndex)
        && aHistoryIndex !== bHistoryIndex) {
      return aHistoryIndex - bHistoryIndex;
    }
    var aWindowOrder = Number(order[aUuid] || 0);
    var bWindowOrder = Number(order[bUuid] || 0);
    if (aWindowOrder !== bWindowOrder) return aWindowOrder - bWindowOrder;
    var aTimestamp = branchMessageTimestampMs(a);
    var bTimestamp = branchMessageTimestampMs(b);
    if (aTimestamp !== bTimestamp) return aTimestamp - bTimestamp;
    return String(aUuid).localeCompare(String(bUuid));
  }

  // True when there is a head pointer worth persisting to KV (the only mutable
  // branch state in the tree model).
  function hasBranchSnapshot(ws) {
    return !!(ws && ws.headUuid);
  }

  // ─── Durable parentUuid tree projection ─────────────────────────────
  // The append-only Memda jsonl is already a tree (every line carries uuid +
  // parentUuid). These pure helpers project the linear "active path" the user sees
  // from that tree + a mutable head-leaf pointer, exactly like ChatGPT/Claude:
  // editing a prompt appends a SIBLING under the same parent; the pager on a node
  // is its sibling set; switching pages moves the head to the chosen sibling's
  // newest leaf. No DOM; tolerant of missing uuids and cycles. This is the ONLY
  // branch model — there is no index-blob fallback.
  var BRANCH_TREE_ROOT = ' root';
  var BRANCH_TREE_PAGE_BOUNDARY = ' older-history';

  function branchTreePageBoundary(parentUuid) {
    return BRANCH_TREE_PAGE_BOUNDARY + ':' + String(parentUuid || '');
  }

  function isProvenRootBranchMessage(message) {
    if (!message || message.role !== 'user') return false;
    var metadata = message.metadata && typeof message.metadata === 'object' ? message.metadata : {};
    var isBranchEdit = message.branchEdit === true || metadata.branchEdit === true;
    var forkedFrom = String(message.forkedFromMessageId || metadata.forkedFromMessageId || '');
    return isBranchEdit && !!forkedFrom;
  }

  function countMessageTreeCycles(parentOf) {
    var done = {};
    var cycles = 0;
    Object.keys(parentOf || {}).forEach(function(start) {
      if (done[start]) return;
      var path = [];
      var at = {};
      var cur = start;
      while (cur && parentOf[cur] && parentOf[cur] !== BRANCH_TREE_ROOT
          && parentOf[cur] !== BRANCH_TREE_PAGE_BOUNDARY && !done[cur]) {
        if (Object.prototype.hasOwnProperty.call(at, cur)) {
          cycles++;
          break;
        }
        at[cur] = path.length;
        path.push(cur);
        cur = parentOf[cur];
      }
      for (var i = 0; i < path.length; i++) done[path[i]] = true;
    });
    return cycles;
  }

  function isConversationGraphMessage(message) {
    var role = String(message && message.role || '');
    var kind = String(message && (message.kind || message.metadata?.kind) || '');
    // Partial assistant rows are ordered narration within one response, not
    // alternate response attempts. Keep them in the rendered transcript via
    // reinsertStrayRows, but never let them mint sibling branches or pagers.
    var r = sessionRuntimeHelpers().v2KindRenderer(message); return (role === 'user' || role === 'assistant') && (!kind || kind === 'conversation' || r === 'prompt' || r === 'answer' || r === 'narration') && !message?.runtimeDiagnostic && message?.metadata?.partial !== true;
  }

  function buildMessageTree(messages, options) {
    options = options || {};
    var nodes = {};
    var order = {};
    var ordered = [];
    var list = Array.isArray(messages) ? messages : [];
    // Pass 1: collect the message nodes (so a parentUuid can be tested against the set).
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (Number.isFinite(Number(options.maxHistoryIndex))
          && (!Number.isFinite(Number(m?.historyIndex))
            || Number(m.historyIndex) > Number(options.maxHistoryIndex))) continue;
      if (!isConversationGraphMessage(m)) continue;
      if (!m || !m.uuid || nodes[m.uuid]) continue;
      nodes[m.uuid] = m;
      order[m.uuid] = i;
      ordered.push(m.uuid);
    }
    // Pass 2: assign each node's EFFECTIVE parent. The Memda jsonl threads
    // parentUuid through intervening tool_call/tool_result parts, so an assistant's
    // raw parentUuid often points to a tool part that is NOT a rendered message. The
    // server now resolves displayParentUuid = the nearest displayed ancestor over the
    // complete record chain, so prefer it (an exact assistant->user edge). Fall back to
    // a raw parentUuid that points to another message (preserves edit-resend siblings),
    // else bridge the dangling edge to the linear predecessor so the user->assistant
    // spine stays intact and the active-path walk doesn't truncate (which leaked the old
    // branch as a duplicate).
    var childrenOf = {};
    var parentOf = {};
    var prevUuid = '';
    var danglingParentCount = 0;
    var pageBoundaryCount = 0;
    var adoptedIslandCount = 0;
    var adoptedRootPromptCount = 0;
    var unprovenRootPromptCount = 0;
    for (var j = 0; j < ordered.length; j++) {
      var uuid = ordered[j];
      var disp = nodes[uuid].displayParentUuid;
      var raw = nodes[uuid].parentUuid;
      var hasDisplayParent = Object.prototype.hasOwnProperty.call(nodes[uuid], 'displayParentUuid');
      var eff;
      if (disp && nodes[disp]) eff = disp;
      else if (hasDisplayParent && (disp === '' || disp === null)) {
        var explicitRootEdit = isProvenRootBranchMessage(nodes[uuid]);
        if (options.repairEnabled !== false && prevUuid && !explicitRootEdit) {
          // Historical readers used to declare every unresolved displayed row a
          // root. Preserve the append-only ordinal spine at read time; strict
          // writers now stamp a durable edge for new rows.
          eff = prevUuid;
          if (nodes[uuid].role === 'user') adoptedRootPromptCount++;
          else adoptedIslandCount++;
        } else {
          eff = BRANCH_TREE_ROOT;
          if (options.repairEnabled === false
              && nodes[uuid].role === 'user'
              && !explicitRootEdit) {
            unprovenRootPromptCount++;
          }
        }
      } else if (hasDisplayParent && disp) {
        if (options.allowPageBoundary === true) {
          // Keep one sentinel per unresolved durable parent. A single shared
          // sentinel would falsely turn children of different unloaded parents
          // into siblings and expose a pager relationship that does not exist.
          eff = branchTreePageBoundary(disp);
          pageBoundaryCount++;
        } else {
          eff = BRANCH_TREE_ROOT;
          danglingParentCount++;
        }
      } else {
        // Only legacy rows that lack displayParentUuid may use the predecessor
        // bridge for raw tool-part parents. An explicit unresolved display edge
        // is evidence, never permission to invent another ancestry.
        eff = (raw && nodes[raw]) ? raw : (prevUuid || BRANCH_TREE_ROOT);
      }
      parentOf[uuid] = eff;
      (childrenOf[eff] = childrenOf[eff] || []).push(uuid);
      prevUuid = uuid;
    }
    Object.keys(childrenOf).forEach(function(pk) {
      childrenOf[pk].sort(function(a, b) {
        return compareBranchMessageOrder(a, b, nodes, order);
      });
    });
    var cycleCount = countMessageTreeCycles(parentOf);
    var ambiguousRootCount = options.repairEnabled === false
      ? Math.max(0, unprovenRootPromptCount - 1)
      : 0;
    return {
      nodes: nodes,
      childrenOf: childrenOf,
      order: order,
      parentOf: parentOf,
      integrity: {
        valid: danglingParentCount === 0 && cycleCount === 0 && ambiguousRootCount === 0,
        reason: danglingParentCount > 0 ? 'dangling_display_parent'
          : (cycleCount > 0 ? 'projection_cycle'
            : (ambiguousRootCount > 0 ? 'ambiguous_root_history' : '')),
        danglingParentCount: danglingParentCount,
        pageBoundaryCount: pageBoundaryCount,
        cycleCount: cycleCount,
        ambiguousRootCount: ambiguousRootCount,
        adoptedIslandCount: adoptedIslandCount,
        adoptedRootPromptCount: adoptedRootPromptCount,
      },
    };
  }

  function activePathFromHead(headUuid, tree) {
    var path = [];
    if (!tree || !tree.nodes) return path;
    var seen = {};
    var cur = headUuid;
    while (cur && tree.nodes[cur] && !seen[cur]) {
      seen[cur] = true;
      path.push(tree.nodes[cur]);
      cur = (tree.parentOf && tree.parentOf[cur]) || '';
      if (cur === BRANCH_TREE_ROOT) cur = '';
    }
    return path.reverse();
  }

  function newestLeaf(uuid, tree) {
    if (!tree || !tree.nodes || !tree.nodes[uuid]) return uuid || null;
    var seen = {};
    var cur = uuid;
    while (cur && !seen[cur]) {
      seen[cur] = true;
      var kids = tree.childrenOf[cur];
      if (!Array.isArray(kids) || kids.length === 0) return cur;
      cur = kids[kids.length - 1];
    }
    return cur;
  }

  // Resolve the head we actually project from. activePathFromHead walks UP only, so a
  // head that has children appended after it (a new turn, e.g. the user typing
  // "go ahead." after an assistant message, or an edit-resend pinning the head to the
  // new prompt before its response exists) would hide those children and collapse the
  // thread to end at the head. So by DEFAULT we advance ANY head DOWN to its newest
  // leaf — the common case is "show the latest turn", and it's correct for stale heads
  // of every role (the "go ahead." regression: assistant head, child hidden).
  //
  // The ONE exception is an explicit delete: deleteFromPrompt pins the head to a
  // remaining ancestor on purpose and the deleted branch still lives in the
  // append-only jsonl, so advancing would resurrect it. A delete marks the head
  // `frozen` (persisted as head_frozen in brain KV); a frozen head stays put. This is
  // the intent-based model: show the newest turn by default, freeze only on the
  // deliberate "stop here" action. Legacy delete-heads predating the flag advance once
  // (rare, self-corrects on the next delete) — accepted tradeoff for never hiding a
  // live reply again.
  function resolveProjectionHead(headUuid, tree, frozen) {
    if (!tree || !tree.nodes || !headUuid || !tree.nodes[headUuid]) return headUuid;
    if (frozen) return headUuid;
    return newestLeaf(headUuid, tree);
  }

  function defaultHeadLeaf(tree) {
    if (!tree || !tree.nodes) return null;
    var bestUuid = null;
    Object.keys(tree.nodes).forEach(function(uuid) {
      if (tree.nodes[uuid] && tree.nodes[uuid].runtimeDiagnostic) return;
      if (!bestUuid || compareBranchMessageOrder(bestUuid, uuid, tree.nodes, tree.order) < 0) {
        bestUuid = uuid;
      }
    });
    if (!bestUuid) {
      Object.keys(tree.nodes).forEach(function(uuid) {
        if (!bestUuid || compareBranchMessageOrder(bestUuid, uuid, tree.nodes, tree.order) < 0) {
          bestUuid = uuid;
        }
      });
    }
    return bestUuid;
  }

  function pagerForNode(nodeUuid, tree) {
    if (!tree || !tree.nodes) return null;
    var node = tree.nodes[nodeUuid];
    if (!node) return null;
    var pk = (tree.parentOf && tree.parentOf[nodeUuid]) || BRANCH_TREE_ROOT;
    var sibs = tree.childrenOf[pk] || [];
    if (sibs.length < 2) return null;
    var idx = sibs.indexOf(nodeUuid);
    if (idx < 0) return null;
    return { index: idx, total: sibs.length, siblings: sibs };
  }

  function switchSiblingHead(nodeUuid, direction, tree) {
    var pager = pagerForNode(nodeUuid, tree);
    if (!pager) return null;
    var target = pager.index + (Number(direction) || 0);
    if (target < 0 || target >= pager.total) return null;
    return newestLeaf(pager.siblings[target], tree);
  }

  function messagesAllHaveUuids(list) {
    if (!Array.isArray(list) || !list.length) return false;
    for (var i = 0; i < list.length; i++) {
      if (!list[i] || !list[i].uuid) return false;
    }
    return true;
  }

  function withoutTombstonedSubtrees(messages, tombstonedSourceIds) {
    if (!hasOwnKeys(tombstonedSourceIds)) return messages;
    var fullTree = buildMessageTree(messages);
    var hidden = Object.create(null);
    var pending = Object.keys(tombstonedSourceIds).filter(function(uuid) {
      return tombstonedSourceIds[uuid] && fullTree.nodes[uuid];
    });
    while (pending.length) {
      var uuid = pending.pop();
      if (hidden[uuid]) continue;
      hidden[uuid] = true;
      (fullTree.childrenOf[uuid] || []).forEach(function(childUuid) { pending.push(childUuid); });
    }
    return messages.filter(function(message) { return !message?.uuid || !hidden[message.uuid]; });
  }

  // A head-leaf uuid that is NOT backed by a durable jsonl record and therefore won't
  // exist on the next reload — currently the server's synthesized live open-turn
  // activity row (uuid `memda-open-turn-*`). Such a uuid must never be persisted as the
  // branch head (the server would fail to resolve it); saveMemdaBranchSnapshot sends ''
  // instead so the server falls back to the default newest leaf.
  function isSyntheticBranchUuid(uuid) {
    return typeof uuid === 'string' && uuid.indexOf('memda-open-turn-') === 0;
  }

  // "durable" = real persisted thread rows, excluding live/optimistic open-turn
  // activity. The Memda jsonl is append-only, so the durable LINEAR set handed to
  // handleHistory only ever grows; its count is a monotonic high-watermark the
  // regression guard uses so a partial/empty refetch can't wipe a finished thread
  // down to "only the prompt". See _durableHistoryWatermark.
  function durableMessages(list, liveTurn) {
    return (Array.isArray(list) ? list : []).filter(function(m) {
      if (!m || !m.role) return false;
      if (m.liveActivity) return false;
      if (liveTurn && isOpenTurnActivityMessage(m)) return false;
      return true;
    });
  }
  function durableCount(list, liveTurn) {
    return durableMessages(list, liveTurn).length;
  }

  // True when the durable parentUuid tree governs this session's view: a tree is
  // built and every visible message carries a uuid. This is the ONLY branch model;
  // a live in-flight turn (whose streaming bubble has no server uuid yet) renders
  // linearly with no pager until the next history reload settles uuids and the tree
  // engages. There is no index-blob fallback.
  function branchTreeActive(ws) {
    // Engaged whenever a tree with at least one uuid'd node has been built. This is no
    // longer gated on EVERY message having a uuid (the old all-or-nothing rule that
    // went inert — disabling the pager for the whole session and collapsing an
    // edit-resend to a linear append — the instant one stray row lacked a uuid).
    // pagerForNode still returns null for a node not in the tree (a live in-flight
    // turn), so a missing uuid degrades to "no pager on that row", not "no branching".
    return !!(ws && ws._branchTree && ws._branchTree.nodes && hasOwnKeys(ws._branchTree.nodes));
  }

  function hasOwnKeys(obj) {
    if (!obj) return false;
    for (var k in obj) { if (Object.prototype.hasOwnProperty.call(obj, k)) return true; }
    return false;
  }

  // Rebuild the tree from the full durable message set and set ws.messages to the
  // active root->leaf path. Honors a pinned head (ws.headUuid) when still valid,
  // else defaults to the newest leaf (a fresh edit is selected). Returns true when
  // applied. ws.messages must still hold the full linear durable history here.
  //
  // Robust engagement: the tree is built ONLY from messages that carry a uuid
  // (buildMessageTree already skips uuid-less rows). Rather than DROP the stray
  // uuid-less rows from the view — or bail out entirely as the old all-or-nothing
  // gate did — we keep them in their original linear slot. They never become tree
  // nodes, so they can't mint a spurious sibling pager; a single missing uuid (e.g. a
  // live open-turn activity row, or a legacy record the server didn't stamp) no longer
  // disables branching for the whole session.
  function logHardHistoryIntegrityFailure(ws, reason, integrity) {
    var signature = String(reason || 'history_projection_invalid');
    if (ws._lastHistoryIntegrityLogged === signature) return;
    ws._lastHistoryIntegrityLogged = signature;
    console.error('[memda-history-repair]', JSON.stringify({
      failure: 'hard_integrity_failure',
      reason: signature,
      adoptedIslands: Number(integrity && integrity.adoptedIslandCount || 0),
      adoptedRootPrompts: Number(integrity && integrity.adoptedRootPromptCount || 0),
    }));
  }

  function isStructuralProjectionFailure(status, error) {
    var structural = {
      dangling_display_parent: true,
      projection_cycle: true,
      duplicate_identity: true,
      duplicate_durable_identity: true,
      materialized_topology_invalid: true,
    };
    return status === 'invalid_structural' || structural[String(error || '')] === true;
  }

  var MEMDA_REPAIR_BANNER_ESCALATE_MS = 10000;

  function historyRepairBannerHonestEnabled() {
    return window.CTM_MEMDA_REPAIR_BANNER_HONEST !== '0';
  }

  function historyRepairSessionId(ws) {
    var id = String(ws && ws.id || '');
    if (id || !ws) return id;
    state.sessions.forEach(function(session, sessionId) {
      if (!id && session && session.memdaState === ws) id = sessionId;
    });
    return id;
  }

  function clearHistoryRepairTimer(ws) {
    if (!ws || !ws._historyRepairTimer) return;
    clearTimeout(ws._historyRepairTimer);
    ws._historyRepairTimer = 0;
  }

  function setHistoryRepairState(ws, nextState, warning) {
    if (!ws) return;
    var previous = String(ws.historyRepairState || '');
    var next = String(nextState || '');
    ws.historyRepairState = next;
    ws.historyRepairWarning = String(warning || '');
    if (previous !== next || !Number(ws._historyRepairStateSince || 0)) {
      ws._historyRepairStateSince = next ? Date.now() : 0;
      ws._historyRepairEscalated = false;
    }
    clearHistoryRepairTimer(ws);
    if (!historyRepairBannerHonestEnabled() || next !== 'rebuilding') return;
    var id = historyRepairSessionId(ws);
    if (!id) return;
    var elapsed = Math.max(0, Date.now() - Number(ws._historyRepairStateSince || 0));
    var delay = Math.max(0, MEMDA_REPAIR_BANNER_ESCALATE_MS - elapsed);
    var controller = ws.historyOperationController;
    var timer = setTimeout(function() {
      if (!ownsHistorySessionOwner(id, ws, controller)) return;
      if (ws._historyRepairTimer !== timer) return;
      ws._historyRepairTimer = 0;
      if (ws.historyRepairState !== 'rebuilding') return;
      if (Date.now() - Number(ws._historyRepairStateSince || 0) < MEMDA_REPAIR_BANNER_ESCALATE_MS) {
        setHistoryRepairState(ws, ws.historyRepairState, ws.historyRepairWarning);
        return;
      }
      ws._historyRepairEscalated = true;
      ws.historyRepairWarning = 'Still refreshing';
      renderSession(id);
    }, delay);
    ws._historyRepairTimer = timer;
    if (ws._historyRepairTimer && typeof ws._historyRepairTimer.unref === 'function') {
      ws._historyRepairTimer.unref();
    }
  }

  function applyTreeProjection(ws) {
    if (!ws || !Array.isArray(ws.messages) || !ws.messages.length) return false;
    var full = Array.isArray(ws.auditMessages) && ws.auditMessages.length ? ws.auditMessages : ws.messages;
    if (ws._historyProjectionValid === false
        && isStructuralProjectionFailure(ws._historyProjectionStatus, ws._historyProjectionError)) {
      if (ws._historyReprojectCompleted !== true) {
        setHistoryRepairState(ws, 'rebuilding', 'Rebuilding conversation history…');
        ws.historyIntegrityError = '';
        requestHistoryReprojection(ws, 'server_projection_invalid');
        ws._branchTree = null;
        ws.activeBranchMessages = full.slice();
        ws.messages = full.slice();
        ws.messageCount = ws.messages.length;
        return false;
      }
      var projectionWasAudit = ws.historyView === 'audit';
      ws.historyIntegrityError = ws._historyProjectionError || 'history_projection_invalid';
      setHistoryRepairState(ws, 'failed', '');
      logHardHistoryIntegrityFailure(ws, ws.historyIntegrityError, null);
      ws._branchTree = null;
      ws.activeBranchMessages = full.slice();
      ws.historyView = 'audit';
      ws.messages = full.slice();
      ws.messageCount = ws.messages.length;
      if (!projectionWasAudit) recordMemdaHistoryRepairMetric('memda_history_audit_flip_total');
      return false;
    }
    var projectedSource = withoutTombstonedSubtrees(full, ws._tombstonedSourceIds);
    var recovery = ws._historyProjectionDiagnostics?.recovery;
    var recoveredToRowIndex = recovery
      && Number.isFinite(Number(recovery.recoveredToRowIndex))
      ? Number(recovery.recoveredToRowIndex)
      : NaN;
    if (Number.isFinite(recoveredToRowIndex)) {
      projectedSource = projectedSource.filter(function(message) {
        return Number.isFinite(Number(message?.historyIndex))
          && Number(message.historyIndex) <= recoveredToRowIndex;
      });
    }
    var tree = buildMessageTree(projectedSource, {
      allowPageBoundary: ws._histHasOlder === true,
      repairEnabled: ws.historyParentAdoptionEnabled !== false,
      maxHistoryIndex: recoveredToRowIndex,
    });
    if (tree && tree.integrity && tree.integrity.valid === false) {
      var localVerdict = String(tree.integrity.reason || 'history_projection_invalid');
      if (ws._lastLocalHistoryInvalidVerdict !== localVerdict) {
        ws._lastLocalHistoryInvalidVerdict = localVerdict;
        ws._historyInvalidVerdictCount = Number(ws._historyInvalidVerdictCount || 0) + 1;
      }
      if (Number(ws._historyInvalidVerdictCount || 0) <= 1) {
        setHistoryRepairState(ws, 'rebuilding', 'Rebuilding conversation history…');
        ws.historyIntegrityError = '';
        requestHistoryReprojection(ws, tree.integrity.reason || 'client_projection_invalid');
        ws._branchTree = null;
        ws.activeBranchMessages = full.slice();
        ws.messages = full.slice();
        ws.messageCount = ws.messages.length;
        return false;
      }
      var treeWasAudit = ws.historyView === 'audit';
      ws.historyIntegrityError = tree.integrity.reason || 'history_projection_invalid';
      setHistoryRepairState(ws, 'failed', '');
      logHardHistoryIntegrityFailure(ws, ws.historyIntegrityError, tree.integrity);
      ws._branchTree = null;
      ws.activeBranchMessages = full.slice();
      ws.historyView = 'audit';
      ws.messages = full.slice();
      ws.messageCount = ws.messages.length;
      if (!treeWasAudit) recordMemdaHistoryRepairMetric('memda_history_audit_flip_total');
      return false;
    }
    ws.historyIntegrityError = '';
    setHistoryRepairState(ws, '', '');
    ws._historyInvalidVerdictCount = 0;
    ws._historyReprojectPending = false;
    ws._lastLocalHistoryInvalidVerdict = '';
    ws._lastHistoryIntegrityLogged = '';
    ws._branchTree = tree;
    var adoptedCount = Number(tree?.integrity?.adoptedIslandCount || 0)
      + Number(tree?.integrity?.adoptedRootPromptCount || 0);
    if (adoptedCount > 0 && adoptedCount !== Number(ws._lastAdoptedHistoryCount || 0)) {
      recordMemdaHistoryRepairMetric(
        'memda_history_adopted_island_total',
        Math.max(0, adoptedCount - Number(ws._lastAdoptedHistoryCount || 0))
      );
      ws._lastAdoptedHistoryCount = adoptedCount;
    }
    // No uuid'd nodes: the durable linear page remains authoritative over stale canonical history.
    if (!tree || !tree.nodes || !hasOwnKeys(tree.nodes)) { ws.activeBranchMessages = full.slice(); setHistoryView(ws, ws.historyView || 'branch'); return false; }
    var defaultHead = defaultHeadLeaf(tree);
    var head = ws.headFrozen
      ? ((ws.headUuid && tree.nodes[ws.headUuid]) ? ws.headUuid : '')
      : ((ws.headUuid && tree.nodes[ws.headUuid])
        ? resolveProjectionHead(ws.headUuid, tree, false)
        : newestLeaf(defaultHead, tree));
    ws.headUuid = head;  // self-heal a prompt-pinned head to its leaf so saves persist the leaf
    // The append-only parent tree is the Conversation rendering authority. The
    // integrity projection is useful for counts/context/audit, but its conversation
    // graph intentionally ignores uuid-less rows; using it here would silently drop
    // a durable row and disable graceful degradation. Project from the tree and
    // reinsert uuid-less rows in their original positions instead.
    var branchMessages = backfillCompletedTurnActivityMessages(
      reinsertStrayRows(activePathFromHead(head, tree), projectedSource),
      ws._lastAssistantToolCalls
    );
    ws.activeBranchMessages = branchMessages;
    if (Array.isArray(ws.auditMessages) && ws.auditMessages.length) {
      setHistoryView(ws, ws.historyView || 'branch');
    } else {
      ws.messages = branchMessages;
    }
    ws.messageCount = ws.messages.length;
    return true;
  }

  function setHistoryView(ws, view) {
    if (!ws) return false;
    view = ['audit', 'branch', 'context', 'lineage'].indexOf(view) >= 0 ? view : 'branch';
    ws.historyView = view;
    var integrity = typeof window !== 'undefined' && window.MemdaHistoryIntegrity;
    if (view === 'lineage') {
      ws.messages = (ws.lineageMessages || []).slice();
    } else if (view === 'branch' && ws._branchTree && ws._branchTree.nodes) {
      // The append-only parent tree is the Conversation rendering authority.
      // Canonical projections enrich it, but must not flatten sibling versions or
      // replace a valid empty tree's durable linear rows with an empty projection.
      ws.messages = (ws.activeBranchMessages || activePathFromHead(ws.headUuid, ws._branchTree)).slice();
    } else if (ws._canonicalProjectionLoaded) {
      ws.messages = (view === 'branch' ? ws.activeBranchMessages
        : view === 'context' ? ws.contextMessages : ws.activityMessages || ws.auditMessages || []).slice();
    } else if (integrity && ws.historyIntegrity) {
      ws.messages = integrity.projectHistoryView(ws.historyIntegrity, view).slice();
    } else if (view === 'branch') {
      ws.messages = (ws.activeBranchMessages || activePathFromHead(ws.headUuid, ws._branchTree)).slice();
    } else if (view === 'context') {
      ws.messages = (ws.contextMessages || ws.activeBranchMessages || []).slice();
    } else {
      ws.messages = (ws.auditMessages || ws.messages || []).slice();
    }
    ws.messageCount = ws.messages.length;
    return true;
  }

  function canonicalConversationUrl(id, suffix) {
    return '/api/memda/conversations/' + encodeURIComponent(memdaBranchSessionId(id)) + (suffix || '');
  }

  function canonicalFetch(url) {
    return fetch(url, { cache: 'no-store' }).then(function(response) {
      if (response.status === 404) return null;
      return response.json().then(function(payload) {
        if (!response.ok) throw new Error(payload.error || 'Canonical conversation request failed');
        return payload.data;
      });
    });
  }

  function selectVisibleAttempt(attempts, selectedId) {
    var visible = (Array.isArray(attempts) ? attempts : []).filter(function(attempt) {
      return attempt && !attempt.deleted;
    });
    var selected = visible.find(function(attempt) { return attempt.id === selectedId; });
    if (selected) return selected;
    var completed = visible.filter(function(attempt) { return attempt.status === 'completed'; });
    return completed[completed.length - 1] || visible[visible.length - 1] || null;
  }

  function canonicalSourceIds(item) {
    var ids = [];
    if (item && item.source_message_id) ids.push(String(item.source_message_id));
    if (item && Array.isArray(item.source_message_ids)) {
      item.source_message_ids.forEach(function(sourceId) {
        sourceId = String(sourceId || '');
        if (sourceId && ids.indexOf(sourceId) < 0) ids.push(sourceId);
      });
    }
    return ids;
  }

  function refreshCanonicalProjections(id, options) {
    var ws = getState(id);
    if (!ws || ws._canonicalProjectionLoading) return Promise.resolve(false);
    var projectionEpoch = Number(ws._canonicalProjectionEpoch || 0);
    ws._canonicalProjectionLoading = true;
    return Promise.all([
      canonicalFetch(canonicalConversationUrl(id)),
      canonicalFetch(canonicalConversationUrl(id, '/activity')),
      canonicalFetch(canonicalConversationUrl(id, '/lineage'))
    ]).then(function(results) {
      if (getState(id) !== ws || Number(ws._canonicalProjectionEpoch || 0) !== projectionEpoch) return false;
      var conversation = results[0];
      if (!conversation) return false;
      ws.canonicalConversation = conversation;
      var conversationMessages = [];
      var canonicalBySource = Object.create(null);
      var canonicalById = Object.create(null);
      var canonicalAttemptBySource = Object.create(null);
      var tombstonedSourceIds = Object.create(null);
      (conversation.turns || []).forEach(function(turn) {
        if (turn.id) canonicalById[turn.id] = turn;
        canonicalSourceIds(turn).forEach(function(sourceId) {
          canonicalBySource[sourceId] = turn;
          if (turn.deleted) tombstonedSourceIds[sourceId] = true;
        });
        if (turn.deleted) return;
        conversationMessages.push({
          role: 'user', content: turn.prompt, timestamp: turn.created_at,
          uuid: turn.source_message_id || '', canonicalTurnId: turn.id,
          parentTurnId: turn.parent_turn_id || null, editOfTurnId: turn.edit_of_turn_id || null,
          retryOfTurnId: turn.retry_of_turn_id || null, versions: turn.versions || [],
          attachments: turn.attachments || []
        });
        var visibleAttempts = (turn.attempts || []).filter(function(attempt) { return !attempt.deleted; });
        for (var visibleAttemptIndex = 0; visibleAttemptIndex < visibleAttempts.length; visibleAttemptIndex++) {
          var attempt = visibleAttempts[visibleAttemptIndex];
          canonicalSourceIds(attempt).forEach(function(sourceId) {
            canonicalAttemptBySource[sourceId] = { turn: turn, attempt: attempt };
          });
        }
        var selectedAttempt = selectVisibleAttempt(visibleAttempts,
          ws._selectedCanonicalAttemptByTurn && ws._selectedCanonicalAttemptByTurn[turn.id]);
        if (selectedAttempt) {
          conversationMessages.push({
            role: 'assistant', content: selectedAttempt.response || selectedAttempt.error || '',
            timestamp: selectedAttempt.completed_at || selectedAttempt.created_at,
            uuid: selectedAttempt.source_message_id || '', attempts: visibleAttempts,
            selectedAttemptId: selectedAttempt.id,
            canonicalTurnId: turn.id, canonicalAttemptId: selectedAttempt.id,
            model: selectedAttempt.model_id || '',
            metadata: { provider: selectedAttempt.provider, status: selectedAttempt.status, attemptNo: selectedAttempt.attempt_no }
          });
        }
      });
      ws._canonicalTurnsBySource = canonicalBySource;
      ws._canonicalTurnsById = canonicalById;
      ws._tombstonedSourceIds = tombstonedSourceIds;
      (ws.auditMessages || []).forEach(function(message) {
        var canonical = message && message.uuid && canonicalBySource[message.uuid];
        if (canonical) {
          message.canonicalTurnId = canonical.id;
          message.parentTurnId = canonical.parent_turn_id || null;
          message.editOfTurnId = canonical.edit_of_turn_id || null;
          message.retryOfTurnId = canonical.retry_of_turn_id || null;
          message.versions = canonical.versions || [];
          message.attempts = canonical.attempts || [];
        }
        var attemptMatch = message && message.uuid && canonicalAttemptBySource[message.uuid];
        if (attemptMatch) {
          var turnAttempts = (attemptMatch.turn.attempts || []).filter(function(attempt) {
            return !attempt.deleted;
          });
          var selectedAttempt = selectVisibleAttempt(turnAttempts,
            ws._selectedCanonicalAttemptByTurn
              && ws._selectedCanonicalAttemptByTurn[attemptMatch.turn.id]);
          message.canonicalTurnId = attemptMatch.turn.id;
          message.canonicalAttemptId = selectedAttempt ? selectedAttempt.id : attemptMatch.attempt.id;
          message.selectedAttemptId = message.canonicalAttemptId;
          message.attempts = turnAttempts;
          if (selectedAttempt) {
            message.content = selectedAttempt.response || selectedAttempt.error || '';
            message.model = selectedAttempt.model_id || '';
            message.metadata = Object.assign({}, message.metadata || {}, {
              provider: selectedAttempt.provider,
              status: selectedAttempt.status,
              attemptNo: selectedAttempt.attempt_no
            });
          }
        }
      });
      // Keep the append-only JSONL parent tree authoritative for Conversation.
      // Canonical rows enrich it with ledger identities and attempts; they are a
      // fallback only for legacy sessions that do not have a durable tree.
      if (ws._branchTree && hasOwnKeys(ws._branchTree.nodes)) {
        ws.messages = (ws.auditMessages || []).slice();
        applyTreeProjection(ws);
      } else if (!Array.isArray(ws.activeBranchMessages) || !ws.activeBranchMessages.length) {
        ws.activeBranchMessages = conversationMessages;
      }
      ws.activityMessages = (results[1] || []).map(function(event) {
        return { role: 'system', content: event.event_type.replace(/_/g, ' ') + (event.entity_id ? ' · ' + event.entity_id : ''),
          timestamp: event.created_at, metadata: { canonicalEvent: event } };
      });
      var lineage = results[2];
      ws.canonicalLineage = lineage || null;
      var ctmSession = state && state.sessions && state.sessions.get(id);
      if (ctmSession && ctmSession.meta) {
        var parentSessionId = lineage && lineage.parent ? String(lineage.parent.id || '') : '';
        if (ctmSession.meta.memdaParentSessionId !== parentSessionId) {
          ctmSession.meta.memdaParentSessionId = parentSessionId;
          if (typeof window.renderSessionList === 'function') window.renderSessionList();
        }
      }
      ws.lineageMessages = lineage ? [{
        role: 'system',
        content: [
          lineage.parent ? 'Parent · ' + (lineage.parent.title || lineage.parent.id) : 'Root session',
          ...(lineage.children || []).map(function(child) { return 'Child · ' + (child.title || child.id); })
        ].join('\n'),
        timestamp: lineage.session && lineage.session.created_at,
        metadata: { lineage: lineage }
      }] : [];
      ws._canonicalProjectionLoaded = true;
      setHistoryView(ws, ws.historyView || 'branch');
      if (!options || options.render !== false) rerenderMemdaSessionPreservingComposer(id);
      return true;
    }).catch(function(error) {
      if (Number(ws._canonicalProjectionEpoch || 0) !== projectionEpoch) return false;
      console.warn('[memda-session] canonical projection unavailable:', error.message);
      return false;
    }).finally(function() {
      if (Number(ws._canonicalProjectionEpoch || 0) === projectionEpoch) {
        ws._canonicalProjectionLoading = false;
      }
    });
  }

  function loadCanonicalDiagnostics(id, options) {
    options = options || {};
    var ws = getState(id);
    if (!ws) return Promise.resolve(false);
    var resource = ws._canonicalDiagnosticsResource;
    if (!resource || typeof resource !== 'object') {
      resource = ws._canonicalDiagnosticsResource = {
        status: ws._canonicalDiagnosticsLoaded ? 'ready' : 'idle',
        epoch: Number(ws._canonicalDiagnosticsEpoch || 0),
        error: '',
        promise: ws._canonicalDiagnosticsPromise || null,
      };
    }
    if (resource.status === 'ready' && !options.force) return Promise.resolve(true);
    if (resource.status === 'loading' && resource.promise) return resource.promise;
    if (resource.status === 'error' && !options.force) return Promise.resolve(false);
    var diagnosticsEpoch = Number(resource.epoch || 0);
    resource.status = 'loading';
    resource.error = '';
    if (ws.detailsOpen) rerenderMemdaSessionPreservingComposer(id);
    var diagnosticsPromise = Promise.all([
      canonicalFetch(canonicalConversationUrl(id, '/context')),
      canonicalFetch(canonicalConversationUrl(id, '/context-generations'))
    ]).then(function(results) {
      if (getState(id) !== ws || ws._canonicalDiagnosticsResource !== resource
          || Number(resource.epoch || 0) !== diagnosticsEpoch) return false;
      ws.diagnosticContextMessages = (results[0] || []).map(function(snapshot) {
        return { role: 'system', content: 'Context snapshot · ' + (snapshot.token_count == null ? 'token count unavailable' : snapshot.token_count + ' tokens'),
          timestamp: snapshot.created_at, metadata: { contextSnapshot: snapshot } };
      });
      (Array.isArray(results[1]) ? results[1] : []).forEach(function(generation) {
        ws.diagnosticContextMessages.unshift({
          role: 'system',
          content: 'Context generation ' + generation.generation + ' · ' + generation.reason,
          timestamp: generation.created_at,
          metadata: { contextGeneration: generation }
        });
      });
      ws._canonicalDiagnosticsLoaded = true;
      resource.status = 'ready';
      resource.error = '';
      if (ws.detailsOpen) rerenderMemdaSessionPreservingComposer(id);
      return true;
    }).catch(function(error) {
      if (getState(id) !== ws || ws._canonicalDiagnosticsResource !== resource
          || Number(resource.epoch || 0) !== diagnosticsEpoch) return false;
      resource.status = 'error';
      resource.error = String(error && error.message || 'Context diagnostics unavailable');
      ws._canonicalDiagnosticsLoaded = false;
      console.warn('[memda-session] canonical diagnostics unavailable:', error.message);
      if (ws.detailsOpen) rerenderMemdaSessionPreservingComposer(id);
      return false;
    }).finally(function() {
      if (resource.promise === diagnosticsPromise && Number(resource.epoch || 0) === diagnosticsEpoch) {
        resource.promise = null;
      }
      if (ws._canonicalDiagnosticsPromise === diagnosticsPromise) ws._canonicalDiagnosticsPromise = null;
    });
    resource.promise = diagnosticsPromise;
    ws._canonicalDiagnosticsPromise = diagnosticsPromise;
    return diagnosticsPromise;
  }

  function mirrorMessageToAudit(ws, message) {
    if (!ws || !message || !Array.isArray(ws.auditMessages)) return;
    if (ctmConvOrderAuthorityClientEnabled()) {
      upsertTranscriptMessageByIdentity(ws.auditMessages, message, 'live');
      return;
    }
    var uuid = message.uuid || '';
    if (uuid && ws.auditMessages.some(function(existing) { return existing && existing.uuid === uuid; })) return;
    ws.auditMessages.push(message);
  }

  function rebuildHistoryIntegrity(ws, options) {
    if (!ws) return null;
    var integrity = typeof window !== 'undefined' && window.MemdaHistoryIntegrity;
    if (!integrity || typeof integrity.buildMemdaHistoryState !== 'function') return null;
    var source = options && Array.isArray(options.sourceMessages)
      ? options.sourceMessages
      : (Array.isArray(ws.auditMessages) ? ws.auditMessages : []);
    ws.historyIntegrity = integrity.buildMemdaHistoryState(source, {
      headUuid: ws.headUuid,
      contextSnapshot: options && options.contextSnapshot,
      hasOlder: ws._histHasOlder === true,
      projectionValid: ws._historyProjectionValid === true,
    });
    ws.auditMessages = ws.historyIntegrity.auditEvents.slice();
    ws.diagnosticMessages = ws.historyIntegrity.diagnosticEvents.slice();
    ws.activeBranchMessages = ws.historyIntegrity.activeBranchMessages.slice();
    ws.contextMessages = ws.historyIntegrity.contextMessages.slice();
    ws.historyCounts = ws.historyIntegrity.counts;
    if (ws.historyIntegrity.activeHeadUuid) ws.headUuid = ws.historyIntegrity.activeHeadUuid;
    return ws.historyIntegrity;
  }

  // Given a tree active path (uuid'd nodes only) and the SOURCE linear list it was
  // projected from, rebuild the view: keep every active-path node AND every uuid-less
  // stray row in its original slot, while tucking inactive-branch (uuid'd, off-path)
  // rows behind the pager. If the active path references a uuid NOT present in the
  // source (a branch SWITCH to a previously-hidden sub-thread), we can't reconstruct
  // the stray positions, so fall back to the raw active path.
  function reinsertStrayRows(activePath, source) {
    if (!Array.isArray(source) || !source.length) return activePath;
    var onPath = Object.create(null);
    for (var i = 0; i < activePath.length; i++) {
      if (activePath[i] && activePath[i].uuid) onPath[activePath[i].uuid] = true;
    }
    var inSource = Object.create(null);
    for (var j = 0; j < source.length; j++) {
      if (source[j] && source[j].uuid) inSource[source[j].uuid] = true;
    }
    for (var k = 0; k < activePath.length; k++) {
      var u = activePath[k] && activePath[k].uuid;
      if (u && !inSource[u]) return activePath;
    }
    var out = [];
    for (var p = 0; p < source.length; p++) {
      var m = source[p];
      if (!m) continue;
      if (m.uuid) {
        if (onPath[m.uuid] || !isConversationGraphMessage(m)) out.push(m);
      }
      else out.push(m);
    }
    return out;
  }

  function branchApiUrl(sessionId) {
    return '/api/memda/chat/branches?session_id=' + encodeURIComponent(sessionId || 'default');
  }

  // Persist ONLY the head-leaf pointer. The durable parentUuid tree is reconstructed
  // from the append-only jsonl on every load, so the head is the single piece of
  // mutable branch state we keep (brain KV memda_session_head:<sid>, written by the
  // branch-state route). No index-blob snapshot is sent.
  function saveMemdaBranchSnapshot(id) {
    var ws = getState(id);
    if (!ws) return Promise.resolve(false);
    var updatedAtMs = Date.now();
    var payload = {
      session_id: memdaBranchSessionId(id),
      updated_at_ms: updatedAtMs,
      // Never persist a synthetic (client-minted) head — it won't exist on the next
      // durable reload. Sending '' lets the server fall back to the default newest leaf.
      head_uuid: isSyntheticBranchUuid(ws.headUuid) ? '' : (ws.headUuid || ''),
      head_frozen: !!ws.headFrozen
    };
    var previousSave = ws._branchSavePromise || Promise.resolve();
    ws._branchSavePromise = previousSave.catch(function() {}).then(function() {
      return fetch('/api/memda/chat/branch-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
    }).then(function(resp) {
      if (!resp.ok) {
        return resp.json().catch(function() { return null; }).then(function(body) {
          var detail = body && body.error ? body.error : 'HTTP ' + resp.status;
          throw new Error('Memda head save failed: ' + detail);
        });
      }
      ws._branchHistoryLoaded = true;
      return true;
    }).catch(function(err) {
      console.warn('[memda-session] head pointer save failed:', err && err.message || err);
      return false;
    });
    return ws._branchSavePromise;
  }

  // Apply the persisted head-leaf pointer to the durable parentUuid tree and
  // re-project the active path. The head is the only mutable branch state; the tree
  // itself is rebuilt from the jsonl in handleHistory. Tolerant of load order: the
  // head is captured even if the tree is built later.
  function applyLoadedBranchSnapshot(id, data) {
    var ws = getState(id);
    if (!ws || !data || typeof data !== 'object') return false;
    if (typeof data.head_uuid === 'string' && data.head_uuid) ws.headUuid = data.head_uuid;
    // The persisted "stop here" marker for a deleted thread (absent on legacy heads).
    if (typeof data.head_frozen !== 'undefined') ws.headFrozen = !!data.head_frozen;
    ws._branchHistoryLoaded = true;
    if (ws._branchTree && ws.headUuid && ws._branchTree.nodes[ws.headUuid]) {
      // Advance a stale head down to its newest leaf (see resolveProjectionHead) so a
      // persisted brain head pointing before a later turn still shows it — unless the
      // head was frozen by an explicit delete.
      ws.headUuid = resolveProjectionHead(ws.headUuid, ws._branchTree, ws.headFrozen);
      // Preserve any uuid-less stray rows in the current view (same source list) so the
      // post-fetch re-projection doesn't silently drop them — matching applyTreeProjection.
      var treePath = backfillCompletedTurnActivityMessages(
        reinsertStrayRows(activePathFromHead(ws.headUuid, ws._branchTree), ws.messages),
        ws._lastAssistantToolCalls
      );
      var treeChanged = treePath.length !== (ws.messages ? ws.messages.length : 0);
      ws.messages = treePath;
      ws.messageCount = treePath.length;
      return treeChanged;
    }
    return false;
  }

  function ensureMemdaBranchSnapshotLoaded(id) {
    var ws = getState(id);
    if (!ws || ws._branchLoadStarted) return;
    ws._branchLoadStarted = true;
    fetch(branchApiUrl(memdaBranchSessionId(id)), { cache: 'no-store' })
      .then(function(resp) {
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        return resp.json();
      })
      .then(function(json) {
        var changed = applyLoadedBranchSnapshot(id, json && (json.data || json));
        var latest = getState(id);
        if (changed && latest && document.getElementById('memda-session-' + id)) {
          latest.renderPending = true;
          if (!isMemdaSessionVisible(id)) return;
          var composerSnapshot = captureComposerState(id);
          renderSession(id);
          restoreComposerState(id, composerSnapshot);
        }
      })
      .catch(function(err) {
        console.warn('[memda-session] branch snapshot load failed:', err && err.message || err);
      })
      .finally(function() {
        var latest = getState(id);
        if (latest) latest._branchHistoryLoaded = true;
      });
  }

  function messageContentForContext(msg) {
    if (!msg) return '';
    if (typeof msg.content === 'string') return msg.content;
    if (typeof msg.text === 'string') return msg.text;
    return String(msg.content || '');
  }

  function contextMessagesForModel(ws, outboundText) {
    var source = ws && Array.isArray(ws.activeBranchMessages) && ws.activeBranchMessages.length
      ? ws.activeBranchMessages
      : ((ws && ws.messages) || []);
    var messages = source
      .map(function(msg) {
        var role = String(msg && msg.role || '').trim();
        if (role !== 'user' && role !== 'assistant') return null;
        var out = {
          role: role,
          content: messageContentForContext(msg)
        };
        if (msg.uuid) {
          out.id = msg.uuid;
          out.uuid = msg.uuid;
        }
        if (msg.displayParentUuid !== undefined) out.parentUuid = msg.displayParentUuid;
        else if (msg.parentUuid !== undefined) out.parentUuid = msg.parentUuid;
        if (Array.isArray(msg.attachments) && msg.attachments.length) out.attachments = cloneJsonSafe(msg.attachments, []);
        return out;
      })
      .filter(function(msg) { return !!msg && (!!msg.content || (msg.attachments && msg.attachments.length)); });
    if (outboundText && messages.length) {
      for (var i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') {
          messages[i].content = outboundText;
          break;
        }
      }
    }
    return messages.slice(-60);
  }

  var _memdaModelRegistryCache = null;
  var _memdaModelRegistryLoaded = false;
  var _memdaModelRegistryPromise = null;
  var _memdaModelAvailabilityMeta = null;
  var _memdaModelRegistryFailedAt = 0;

  function promptEditorApi() {
    try {
      if (typeof PE !== 'undefined') return PE;
    } catch (_) {}
    return window.PE || null;
  }

  // ---------- markdown ----------
  // Uses marked + DOMPurify when available (both loaded globally in index.html)
  var RAW_DSML_MARKER = '(?:[|｜]\\s*){1,2}DSML\\s*(?:[|｜]\\s*){1,2}';
  var RAW_DSML_TOOL_CALLS_RE = new RegExp('<\\s*' + RAW_DSML_MARKER + '\\s*tool_calls\\s*>[\\s\\S]*?<\\/\\s*' + RAW_DSML_MARKER + '\\s*tool_calls\\s*>', 'gi');
  var RAW_DSML_INVOKE_RE = new RegExp('<\\s*' + RAW_DSML_MARKER + '\\s*invoke\\b[^>]*>[\\s\\S]*?<\\/\\s*' + RAW_DSML_MARKER + '\\s*invoke\\s*>', 'gi');

  function stripToolControlMarkup(text) {
    if (!text) return '';
    return String(text)
      .replace(RAW_DSML_TOOL_CALLS_RE, '')
      .replace(RAW_DSML_INVOKE_RE, '')
      .trim();
  }

  function renderMarkdown(text) {
    if (!text) return '';
    // Render the Memda chat body through the SAME markdown
    // primitive as the Conversation tab / Review page (MR.formatMsgText —
    // marked+gfm → DOMPurify → tool-badge + local-image-ref normalization +
    // cleanup) so the two surfaces can never drift. Falls back to the local
    // marked+DOMPurify path if MR is not yet loaded.
    var MRg = (typeof window !== 'undefined' && window.MR)
      || (typeof globalThis !== 'undefined' && globalThis.MR) || null;
    if (MRg && typeof MRg.formatMsgText === 'function') {
      try { return MRg.formatMsgText(text); } catch (e) { /* fall through to local */ }
    }
    try {
      var html = (typeof marked !== 'undefined' && marked.parse)
        ? marked.parse(text)
        : basicEscape(text);
      if (typeof DOMPurify !== 'undefined') {
        html = DOMPurify.sanitize(html, { ADD_ATTR: ['style'] });
      }
      return html;
    } catch (e) {
      return basicEscape(text);
    }
  }

  function _hasMeaningfulMarkdownContent(node) {
    if (!node) return false;
    if (node.nodeType === 3) return !!String(node.textContent || '').trim();
    if (node.nodeType !== 1) return false;

    var tag = String(node.tagName || '').toLowerCase();
    if (tag === 'hr' || tag === 'br') return false;
    if (tag === 'img' || tag === 'svg' || tag === 'canvas' || tag === 'video') return true;
    if (String(node.textContent || '').trim()) return true;

    var children = node.childNodes || [];
    for (var i = 0; i < children.length; i++) {
      if (_hasMeaningfulMarkdownContent(children[i])) return true;
    }
    return false;
  }

  function _isMarkdownWhitespaceNode(node) {
    return !!node && node.nodeType === 3 && !String(node.textContent || '').trim();
  }

  function _isMarkdownSpacerNode(node) {
    return !!node
      && node.nodeType === 1
      && String(node.tagName || '').toLowerCase() === 'br';
  }

  function _isMarkdownSeparatorNode(node) {
    return !!node
      && node.nodeType === 1
      && String(node.tagName || '').toLowerCase() === 'hr';
  }

  function _isMarkdownHeadingNode(node) {
    return !!node
      && node.nodeType === 1
      && /^h[1-6]$/.test(String(node.tagName || '').toLowerCase());
  }

  function _markdownSignificantSibling(node, fromEnd) {
    var sibling = node ? (fromEnd ? node.previousSibling : node.nextSibling) : null;
    while (sibling) {
      if (_isMarkdownWhitespaceNode(sibling) || _isMarkdownSpacerNode(sibling)) {
        sibling = fromEnd ? sibling.previousSibling : sibling.nextSibling;
        continue;
      }
      return sibling;
    }
    return null;
  }

  function _removeEdgeMarkdownSeparators(root, fromEnd) {
    var node = fromEnd ? root.lastChild : root.firstChild;
    var removable = [];
    var sawSeparator = false;

    while (node) {
      var next = fromEnd ? node.previousSibling : node.nextSibling;
      if (_isMarkdownWhitespaceNode(node) || _isMarkdownSpacerNode(node)) {
        removable.push(node);
        node = next;
        continue;
      }
      if (_isMarkdownSeparatorNode(node)) {
        sawSeparator = true;
        removable.push(node);
        node = next;
        continue;
      }
      break;
    }

    if (!sawSeparator) return;
    for (var i = 0; i < removable.length; i++) removable[i].remove();
  }

  function _removeHeadingAdjacentSeparators(root) {
    var topLevelNodes = Array.prototype.slice.call(root.childNodes || []);
    for (var i = 0; i < topLevelNodes.length; i++) {
      var child = topLevelNodes[i];
      if (!_isMarkdownSeparatorNode(child)) continue;
      var prev = _markdownSignificantSibling(child, true);
      var next = _markdownSignificantSibling(child, false);
      if (_isMarkdownHeadingNode(prev) || _isMarkdownHeadingNode(next)) child.remove();
    }
  }

  function cleanupMarkdownArtifacts(root) {
    if (!root) return;

    // Memda coding sessions are dense agent transcripts. Model-authored
    // markdown thematic breaks (`---`) read as phantom output rails between
    // tool/progress rows, especially while the next turn is still thinking.
    // Keep structure in headings/tool groups and remove the rendered rails.
    var separators = root.querySelectorAll('hr');
    for (var s = 0; s < separators.length; s++) separators[s].remove();

    var hasMeaningfulContent = false;
    var children = root.childNodes || [];
    for (var i = 0; i < children.length; i++) {
      if (_hasMeaningfulMarkdownContent(children[i])) {
        hasMeaningfulContent = true;
        break;
      }
    }

    if (!hasMeaningfulContent) {
      var emptySeparators = root.querySelectorAll('hr');
      for (var e = 0; e < emptySeparators.length; e++) emptySeparators[e].remove();
      return;
    }

    _removeEdgeMarkdownSeparators(root, false);
    _removeEdgeMarkdownSeparators(root, true);
    _removeHeadingAdjacentSeparators(root);

    var sawSeparatorInRun = false;
    var topLevelNodes = Array.prototype.slice.call(root.childNodes || []);
    for (var n = 0; n < topLevelNodes.length; n++) {
      var child = topLevelNodes[n];
      var isWhitespaceText = _isMarkdownWhitespaceNode(child);
      var isSeparator = _isMarkdownSeparatorNode(child);
      var isSpacer = _isMarkdownSpacerNode(child);

      if (isSeparator) {
        if (sawSeparatorInRun) child.remove();
        sawSeparatorInRun = true;
        continue;
      }

      if (isWhitespaceText || isSpacer) continue;
      sawSeparatorInRun = false;
    }
  }

  // default-ON gate
  // for the streaming render-cost bounds. Flag-off restores the
  // full-walk / remove+recreate behavior byte-for-byte.
  function _memdaRenderBoundsEnabled() {
    return typeof window === 'undefined' || window.CTM_MEMDA_RENDER_BOUNDS !== false;
  }

  function cleanupMessageAreaArtifacts(container, opts) {
    if (!container) return;
    // when a scopeEl is passed and render-bounds are enabled, walk only the
    // mutated subtree instead of every .memda-msg-body/.memda-tool-card in the
    // whole transcript. Turn-final/full-render callers omit opts.scopeEl and get
    // the original full-container walk.
    var scopeEl = (opts && opts.scopeEl && _memdaRenderBoundsEnabled()) ? opts.scopeEl : null;
    var root = scopeEl || container;
    var bodies = root.querySelectorAll ? root.querySelectorAll('.memda-msg-body') : [];
    for (var i = 0; i < bodies.length; i++) cleanupMarkdownArtifacts(bodies[i]);
    if (scopeEl && scopeEl.classList && scopeEl.classList.contains('memda-msg-body')) {
      cleanupMarkdownArtifacts(scopeEl);
    }
    var emptyToolCards = root.querySelectorAll ? root.querySelectorAll('.memda-tool-card') : [];
    for (var c = 0; c < emptyToolCards.length; c++) {
      var card = emptyToolCards[c];
      if (!card.textContent.trim() && !card.querySelector('button,input,textarea,img,svg')) card.remove();
    }
    var emptyLivePanels = root.querySelectorAll ? root.querySelectorAll('.memda-live-activity') : [];
    for (var p = 0; p < emptyLivePanels.length; p++) {
      if (!emptyLivePanels[p].textContent.trim()) emptyLivePanels[p].remove();
    }
  }

  function basicEscape(text) {
    return escHtml(text).replace(/\n/g, '<br>');
  }
  // one clipboard writer — copyText owns the async API then the execCommand fallback.
  function copyTextToClipboard(text) {
    return CtmClientPlatform.copyText(text).then(function(result) {
      if (result && result.ok) return result;
      throw new Error((result && result.error) || 'copy failed');
    });
  }

  var copyFeedbackController = null;
  function getCopyFeedbackController() {
    if (!copyFeedbackController) copyFeedbackController = sessionRuntimeHelpers().createCopyFeedbackController({
      getState: getState,
      hash: historyLifecycleSessionHash,
      now: Date.now,
      setTimeout: setTimeout,
      clearTimeout: clearTimeout,
    });
    return copyFeedbackController;
  }
  function setCopyButtonState(btn, label, context) {
    getCopyFeedbackController().set(btn, label, context);
  }

  function addCopyButtonsToBlocks(root, sessionId) {
    if (!root) return;
    var blocks = root.querySelectorAll('pre');
    for (var i = 0; i < blocks.length; i++) {
      var pre = blocks[i];
      if (!pre || pre.closest('.memda-copy-block')) continue;
      var wrapper = document.createElement('div');
      wrapper.className = 'memda-copy-block';
      pre.parentNode.insertBefore(wrapper, pre);
      wrapper.appendChild(pre);

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'memda-copy-btn';
      btn.textContent = 'Copy';
      btn.title = 'Copy this block';
      btn.setAttribute('aria-label', 'Copy this block');
      var feedbackKey = getCopyFeedbackController().key(pre.textContent || '');
      getCopyFeedbackController().restore(btn, sessionId, feedbackKey);
      (function(copySource, copyButton, copySessionId, copyKey) {
        copyButton.addEventListener('click', function(e) {
          e.preventDefault();
          e.stopPropagation();
          copyButton.disabled = true;
          copyTextToClipboard(copySource.textContent || '').then(function() {
            setCopyButtonState(copyButton, 'Copied', {
              sessionId: copySessionId,
              key: copyKey,
            });
            if (typeof toast === 'function') toast('Block copied', { type: 'success', duration: 1500 });
          }).catch(function() {
            setCopyButtonState(copyButton, 'Failed', {
              sessionId: copySessionId,
              key: copyKey,
            });
            if (typeof toast === 'function') toast('Copy failed', { type: 'error', duration: 2000, key: 'memda-copy-failed', rateLimitMs: 0 });
          });
        });
      })(pre, btn, sessionId, feedbackKey);
      wrapper.appendChild(btn);
    }
  }

  // ---------- time formatting ----------
  function fmtTime(ts) {
    if (!ts) return '';
    var d = new Date(ts);
    if (!Number.isFinite(d.getTime())) return '';
    return d.toLocaleString([], {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  }

  function fmtLatency(ms) {
    if (!ms && ms !== 0) return '';
    if (ms < 1000) return 'answered in ' + ms + ' ms';
    return 'answered in ' + (ms / 1000).toFixed(1) + ' s';
  }

  // Keep the cost chip in sync with the legacy hidden shadow nodes. Older code
  // paths still update `memda-tokens-<id>` / `memda-cost-<id>` directly; the
  // model picker owns token display, so only cost is surfaced here.
  function _syncMemdaStatChip(id) {
    var chip = document.getElementById('memda-stats-' + id);
    if (!chip) return;
    var costEl = document.getElementById('memda-cost-' + id);
    var costText = (costEl && costEl.textContent || '').trim();
    var hasCost = costText && costText !== '$0.00' && costText !== '$0';
    if (!hasCost) {
      chip.style.display = 'none';
      return;
    }
    chip.textContent = costText;
    chip.style.display = '';
  }

  // MutationObserver wires shadow → chip on first session render. Idempotent.
  function _ensureStatObserver(id) {
    var chip = document.getElementById('memda-stats-' + id);
    var tokenEl = document.getElementById('memda-tokens-' + id);
    var costEl = document.getElementById('memda-cost-' + id);
    if (!chip || !tokenEl || !costEl) return;
    if (chip._memdaStatObserved) return;
    chip._memdaStatObserved = true;
    var run = function() { _syncMemdaStatChip(id); };
    var mo = new MutationObserver(run);
    mo.observe(tokenEl, { childList: true, characterData: true, subtree: true });
    mo.observe(costEl, { childList: true, characterData: true, subtree: true });
    run();
  }

  // ⋯ overflow menu for the merged header. Houses rare actions like
  // Copy Command. Closes on outside-click / Escape.
  var _memdaHeaderOverflow = null;
  function _toggleHeaderOverflowMenu(id, anchor) {
    if (_memdaHeaderOverflow && _memdaHeaderOverflow.sessionId === id) {
      _closeHeaderOverflowMenu();
      return;
    }
    _closeHeaderOverflowMenu();
    var menu = document.createElement('div');
    menu.className = 'memda-header-overflow-menu';
    menu.dataset.sessionId = id;

    var addSection = function(text) {
      var s = document.createElement('div');
      s.className = 'memda-header-overflow-section';
      s.textContent = text;
      menu.appendChild(s);
    };
    var addItem = function(text, title, handler) {
      var item = document.createElement('button');
      item.type = 'button';
      item.className = 'memda-header-overflow-item';
      item.textContent = text;
      if (title) item.title = title;
      item.onclick = function() { handler(); _closeHeaderOverflowMenu(); };
      menu.appendChild(item);
      return item;
    };
    var addSep = function() {
      var sep = document.createElement('div');
      sep.className = 'memda-header-overflow-sep';
      menu.appendChild(sep);
    };

    // Session
    addSection('Session');
    addItem('📋 Copy command', 'Copy CLI command to resume this session', function() {
      var s = state.sessions.get(id);
      var cwd = s && s.meta ? s.meta.cwd || '' : '', fsp = globalThis.CtmFsPath || (typeof require === 'function' ? require('./core/fs-path.js') : null); // the one copy of the path rules
      var cmd = cwd && fsp ? (fsp.flavorForPath(cwd, s.meta.machine) === 'win32' ? 'Set-Location -LiteralPath ' + fsp.quoteArg(cwd, 'win32') + '; memda --session ' + id : 'cd ' + fsp.quoteArg(cwd, 'posix') + ' && memda --session ' + id) : 'memda --session ' + id;
      var doneToast = function() { if (typeof toast === 'function') toast('Command copied'); };
      // copyText owns the execCommand fallback (the old `.catch` was dead — the call threw
      // synchronously when navigator.clipboard was undefined, so the fallback never ran).
      CtmClientPlatform.copyText(cmd).then(function(result) {
        if (result && result.ok) doneToast();
      });
    });
    addItem('🗜 Compact context', 'Summarize earlier turns to free up the context window', function() {
      _compactMemdaSession(id);
    });

    // Review (CTM keeps Review inside the ⋯ menu — match that, no loose button).
    addSep();
    addSection('Review');
    addItem('📝 Review changes →', 'Open the review panel for this session', function() {
      if (typeof openSessionReview === 'function') openSessionReview(id);
    });

    document.body.appendChild(menu);
    var rect = anchor.getBoundingClientRect();
    menu.style.position = 'fixed';
    menu.style.top = (rect.bottom + 4) + 'px';
    menu.style.right = (window.innerWidth - rect.right) + 'px';
    menu.style.zIndex = '1200';

    var onDocDown = function(ev) {
      if (menu.contains(ev.target) || anchor.contains(ev.target)) return;
      _closeHeaderOverflowMenu();
    };
    var onKey = function(ev) {
      if (ev.key === 'Escape') _closeHeaderOverflowMenu();
    };
    document.addEventListener('mousedown', onDocDown, true);
    document.addEventListener('keydown', onKey, true);
    _memdaHeaderOverflow = { menu: menu, sessionId: id, onDocDown: onDocDown, onKey: onKey };
  }
  function _closeHeaderOverflowMenu() {
    if (!_memdaHeaderOverflow) return;
    document.removeEventListener('mousedown', _memdaHeaderOverflow.onDocDown, true);
    document.removeEventListener('keydown', _memdaHeaderOverflow.onKey, true);
    if (_memdaHeaderOverflow.menu && _memdaHeaderOverflow.menu.parentNode) {
      _memdaHeaderOverflow.menu.parentNode.removeChild(_memdaHeaderOverflow.menu);
    }
    _memdaHeaderOverflow = null;
  }

  // Manual /compact for a Memda coding session. Submits the same "/compact" turn
  // the auto-compactor uses, so manual == auto on demand (Codex-faithful — the
  // orchestrator intercepts a bare "/compact" prompt via runManualCodingCompaction).
  async function _compactMemdaSession(id) {
    var ws = getState(id);
    if (ws && ws.isGenerating) {
      if (typeof toast === 'function') toast('Wait for the current turn to finish, then compact.', { type: 'info' });
      return;
    }
    if (typeof sendOutboundMessage !== 'function') return;
    var result = await sendOutboundMessage(id, '/compact', []);
    if (result && result.ok && typeof toast === 'function') {
      toast('Compacting context…', { type: 'info' });
    }
  }

  // CTM-consistent compaction nudge: when the context window is filling up
  // (>=75%, the auto-compactor's summarize threshold) show the same `.compact-banner`
  // the Claude/Codex sessions use, anchored to the non-scrolling `.memda-session`
  // container (NOT the scroll area). Dismissible per session; hidden mid-turn.
  var MEMDA_COMPACT_BANNER_PCT = 75;
  function _updateMemdaCompactBanner(id) {
    var container = document.getElementById('memda-session-' + id);
    if (!container) return;
    var ws = getState(id);
    var tokens = currentSessionTokens(id);
    var pct = (tokens && typeof tokens.ctxPct === 'number') ? tokens.ctxPct : 0;
    var existing = container.querySelector(':scope > .memda-compact-banner');
    var hide = pct < MEMDA_COMPACT_BANNER_PCT || (ws && ws._compactBannerDismissed) || (ws && ws.isGenerating);
    // dismissed through the page's ONE store (js/core/notice-dismiss.js), keyed per
    // session: the dismissal survives a reload, and a different session's nudge still shows.
    if (window.CtmNoticeDismiss?.isDismissed?.('compact-suggestion-banner', String(id))) hide = true;
    if (hide) {
      if (existing) existing.remove();
      return;
    }
    var msgText = 'Context ' + pct + '% full. Compact to free space for longer conversations.';
    if (existing) {
      var m = existing.querySelector('.compact-msg');
      if (m) { m.textContent = msgText; m.title = msgText; }
      return;
    }
    var banner = document.createElement('div');
    banner.className = 'compact-banner memda-compact-banner';
    var msgEl = document.createElement('span');
    msgEl.className = 'compact-msg';
    msgEl.textContent = msgText;
    msgEl.title = msgText;
    banner.appendChild(msgEl);
    var compactBtn = document.createElement('button');
    compactBtn.type = 'button';
    compactBtn.textContent = 'Compact';
    compactBtn.onclick = function() { _compactMemdaSession(id); };
    banner.appendChild(compactBtn);
    var dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'compact-dismiss';
    dismissBtn.setAttribute('aria-label', 'Dismiss compact suggestion');
    dismissBtn.title = 'Dismiss';
    dismissBtn.textContent = '×';
    dismissBtn.onclick = function() {
      var s = getState(id);
      if (s) s._compactBannerDismissed = true;
      window.CtmNoticeDismiss?.dismiss?.('compact-suggestion-banner', String(id));
      banner.remove();
    };
    banner.appendChild(dismissBtn);
    container.appendChild(banner);
  }

  // composer-adjacent affordance: when the session's
  // last turn ended in any non-completed terminal state, a slim persistent
  // bar sits just above the composer offering one-click Resume — reuses the
  // .memda-compact-banner in-flow pattern rather than inventing new banner
  // machinery. Disappears on any new submit (ws.isGenerating) or once a
  // newer prompt supersedes the terminal card.
  function lastTerminalActivityMessage(ws) {
    var messages = Array.isArray(ws && ws.messages) ? ws.messages : [];
    for (var i = messages.length - 1; i >= 0; i--) {
      var m = messages[i];
      if (!m) continue;
      if (m.role === 'user') return null; // a newer prompt superseded this card
      if (m.liveActivity && m.metadata && (m.metadata.terminal || m.metadata.stopped)) return m;
    }
    return null;
  }

  function _updateMemdaInterruptedBanner(id) {
    var banner = document.getElementById('memda-interrupted-banner-' + id);
    if (!banner) return;
    var ws = getState(id);
    if (ws && ws.goalProjection) {
      while (banner.firstChild) banner.removeChild(banner.firstChild);
      banner.hidden = true;
      return;
    }
    // The durable transcript may still end in an interrupted turn while a
    // newer run is already active. Treat the canonical WORK snapshot as an
    // equal source of liveness: stale `isGenerating` must never resurrect a
    // Continue action for an older turn.
    var hasActiveWork = !!(ws && workStateHasActiveWork(ws.workState));
    var last = (ws && !ws.isGenerating && !hasActiveWork) ? lastTerminalActivityMessage(ws) : null;
    var meta = last && last.metadata ? last.metadata : null;
    var terminal = meta ? (meta.terminal || (meta.stopReason ? { stopReason: meta.stopReason } : null)) : null;
    var presentation = terminal ? terminalPresentation(terminal) : null;
    while (banner.firstChild) banner.removeChild(banner.firstChild);
    if (!presentation) {
      banner.hidden = true;
      return;
    }
    var msgEl = document.createElement('span');
    msgEl.className = 'memda-interrupted-banner-msg';
    var when = last.timestamp && typeof timeAgo === 'function' ? timeAgo(last.timestamp) : '';
    msgEl.textContent = presentation.icon + ' ' + presentation.label + (when ? ' ' + when : '') + ' — ' + presentation.reasonPhrase;
    banner.appendChild(msgEl);
    var resumeBtn = document.createElement('button');
    resumeBtn.type = 'button';
    resumeBtn.className = 'memda-interrupted-banner-resume';
    // a failed run reads "Retry run" — everything else keeps "Continue run".
    var isFailedRun = presentation.status === 'failed';
    resumeBtn._memdaIdleLabel = isFailedRun ? 'Retry run' : 'Continue run';
    resumeBtn.textContent = resumeBtn._memdaIdleLabel;
    resumeBtn.setAttribute('aria-label', isFailedRun ? 'Retry failed Memda run' : 'Continue interrupted Memda run');
    resumeBtn.addEventListener('click', function() { resumeTerminalTurn(id, terminal, resumeBtn); });
    banner.appendChild(resumeBtn);
    banner.hidden = false;
  }

  // Empty-state chips — when a session opens with zero messages,
  // show 3 example prompts that prefill the input on click. Reduces
  // cold-start friction. Removed automatically after the first user message.
  var EMPTY_STATE_PROMPTS = [
    { label: 'Explore this codebase', prompt: 'Take a look at this project and give me a quick architecture overview.' },
    { label: 'Find a bug', prompt: 'Run the test suite and help me debug whatever fails.' },
    { label: 'Paste a screenshot', prompt: 'I will paste a screenshot — tell me what is wrong with the UI.' }
  ];
  function _hasRenderableMessages(ws) {
    return !!(ws && (
      (ws.messageCount || 0) > 0
      || (ws.messages && ws.messages.length)
      || (ws.diagnosticMessages && ws.diagnosticMessages.length)
    ));
  }

  function createHistoryLifecycle(sessionId, timelineIdentity) {
    return {
      key: { sessionId: String(sessionId || ''), timelineIdentity: timelineIdentity || null },
      canonical: {
        itemsById: Object.create(null),
        itemMetaById: Object.create(null),
        orderedIds: [],
      },
      coverage: {
        level: 'unobserved', authoritative: false, complete: false, generation: 0,
        orderingGeneration: 0,
        lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null, gaps: [],
      },
      freshness: { state: 'unknown', observedAt: null },
      lastError: null,
      catchUp: createHistoryCatchUpState(),
    };
  }

  // a lag-only catching-up page is a lifecycle STATE, not a gap — this
  // tracks it across frames so the strip can render "Syncing" quietly and
  // escalate only on a real stall, never on a single frame.
  function createHistoryCatchUpState() {
    return {
      active: false, lagBytes: 0, lagSeconds: 0, sinceMs: 0, frames: 0,
      lastLagBytes: 0, stalled: false, nonShrinkingFrames: 0,
    };
  }

  function ensureHistoryLifecycle(id, ws) {
    if (!ws) return createHistoryLifecycle(id);
    if (!ws.historyLifecycle || !ws.historyLifecycle.coverage || !ws.historyLifecycle.canonical) {
      ws.historyLifecycle = createHistoryLifecycle(id);
    }
    if (!ws.historyLifecycle.canonical.itemMetaById) {
      ws.historyLifecycle.canonical.itemMetaById = Object.create(null);
    }
    if (!ws.historyLifecycle.catchUp) {
      ws.historyLifecycle.catchUp = createHistoryCatchUpState();
    }
    if (ws.historyLifecycle.canonical.orderedIds.length === 0
        && Array.isArray(ws._durableHistoryRows) && ws._durableHistoryRows.length > 0) {
      mergeHistoryLifecycleItems(ws.historyLifecycle, ws._durableHistoryRows, true);
    }
    return ws.historyLifecycle;
  }

  function historyLifecycleRequestLane(mode) {
    mode = String(mode || 'replace');
    if (mode === 'prepend') return 'older';
    if (mode === 'newer' || mode === 'append') return 'newer';
    return 'history';
  }

  function ownsHistorySessionOwner(id, ws, controller) {
    var currentSession = state.sessions.get(id);
    return !!controller && !!ws && !!currentSession && currentSession.memdaState === ws
      && ws.historyOperationController === controller
      && !controller.diagnostics().disposed;
  }

  function ensureHistoryOperationController(id, ws) {
    if (!ws) return null;
    if (!ws.historyOperationController) {
      var controller;
      function ownsControllerScope() {
        var currentSession = state.sessions.get(id);
        return !!ws && !!currentSession && currentSession.memdaState === ws
          && ws.historyOperationController === controller;
      }
      controller = HistoryOperationController.createHistoryOperationController({
        sessionId: id,
        defaultTimeoutMs: MEMDA_HISTORY_REQUEST_TIMEOUT_MS,
        onTimeout: function(operation) {
          if (!ownsHistorySessionOwner(id, ws, controller)) return;
          handleOwnedHistoryTimeout(id, operation);
        },
        onTransition: function(effect) {
          if (!ownsControllerScope()) return;
          var operation = effect && effect.operation;
          if (!operation) return;
          recordHistoryProtocolEvent(id, ws, 'history_operation_transition', {
            requestId: operation.requestId,
            cycleId: operation.cycleId,
            contentEpoch: operation.contentEpoch,
            lane: operation.lane,
            mode: operation.mode,
            transport: operation.transport,
            status: operation.status,
            reason: operation.terminalReason || '',
            durationMs: Math.max(0, Number(operation.completedAt || 0) - Number(operation.startedAt || 0)),
            releasedLane: effect.releasedLane || '',
            prunedCount: Array.isArray(effect.prunedRequestIds) ? effect.prunedRequestIds.length : 0,
          });
          var diagnostics = ws.historyOperationController
            && ws.historyOperationController.diagnostics();
          if (diagnostics) {
            recordHistoryProtocolEvent(id, ws, 'history_operation_retained', {
              requestId: operation.requestId,
              terminalCount: diagnostics.terminalCount,
              pendingCount: diagnostics.pendingCount,
              deadlineCount: diagnostics.deadlineCount,
            });
            if (diagnostics.deadlines.some(function(deadline) {
              return deadline.requestId === operation.requestId;
            })) {
              recordHistoryProtocolEvent(id, ws, 'history_orphan_deadline_total', {
                requestId: operation.requestId,
                reason: operation.status,
                orphanDeadlineCount: 1,
              });
            }
          }
        },
      });
      ws.historyOperationController = controller;
    }
    return ws.historyOperationController;
  }

  function closeExternalInteractionClient(id) {
    var interactionClient = _externalInteractionClients.get(id);
    if (!interactionClient) return false;
    _externalInteractionClients.delete(id);
    if (typeof interactionClient.close === 'function') interactionClient.close();
    return true;
  }

  function throwHistoryDisposalErrors(errors) {
    if (!errors.length) return;
    if (errors.length === 1) throw errors[0];
    throw new AggregateError(errors, 'History session disposal failed');
  }

  function disposeSession(id, reason) {
    var session = state.sessions.get(id);
    var ws = session && session.memdaState;
    var controller = ws && ws.historyOperationController;
    var errors = [];
    var disposed = false;
    try {
      if (controller && typeof controller.dispose === 'function') {
        controller.dispose(reason || 'session-disposed');
        disposed = true;
      }
    } catch (error) {
      errors.push(error);
    }
    try {
      if (ws) {
        Object.keys(ws._requestDeadlines || {}).forEach(function(key) {
          clearWsRequestDeadline(ws, key);
        });
        if (ws._historyAutoRetryTimer) clearTimeout(ws._historyAutoRetryTimer);
        ws._historyAutoRetryTimer = 0;
        if (ws._historyFloorRetryTimer) clearTimeout(ws._historyFloorRetryTimer);
        ws._historyFloorRetryTimer = null;
        clearHistoryRepairTimer(ws);
        if (ws._historyRepairRegistry) {
          Array.from(ws._historyRepairRegistry.requestsById.values()).forEach(function(operation) {
            if (operation.status === 'pending') {
              HistoryRequestRegistry.completeRepairOperation(
                ws._historyRepairRegistry, operation.requestId, 'cancelled',
                reason || 'session-disposed', Date.now()
              );
            }
          });
        }
        ws._historyReprojectPending = false;
        ws._historyFallbackInFlight = false;
      }
    } catch (error) {
      errors.push(error);
    }
    try {
      if (closeExternalInteractionClient(id)) disposed = true;
    } catch (error) {
      errors.push(error);
    }
    throwHistoryDisposalErrors(errors);
    return disposed;
  }

  function disposeAllSessions(reason) {
    var ids = new Set(_externalInteractionClients.keys());
    state.sessions.forEach(function(_session, id) { ids.add(id); });
    var errors = [];
    ids.forEach(function(id) {
      try {
        disposeSession(id, reason || 'pagehide');
      } catch (error) {
        errors.push(error);
      }
    });
    throwHistoryDisposalErrors(errors);
  }

  function suspendExternalInteractionClients() {
    Array.from(_externalInteractionClients.keys()).forEach(closeExternalInteractionClient);
  }

  function restoreExternalInteractionClients() {
    state.sessions.forEach(function(_session, id) {
      var ws = getState(id);
      var interaction = ws && ws.goalProjection && ws.goalProjection.interaction;
      if (!interaction || !interaction.interactionId) return;
      var client = externalInteractionClient(id);
      if (client && typeof client.hydrate === 'function') {
        Promise.resolve(client.hydrate(interaction.interactionId)).catch(function() {
          renderGoalStrip(id);
          renderWorkBar(id);
        });
      } else {
        renderGoalStrip(id);
        renderWorkBar(id);
      }
    });
  }

  function beginHistoryLifecycleRequest(history, request) {
    if (!history) return null;
    request = request || {};
    var mode = String(request.mode || 'replace');
    var lane = String(request.lane || historyLifecycleRequestLane(mode));
    var requestedId = Math.max(0, Number(request.requestId || 0));
    var controller = _historyTestControllerByProjection.get(history);
    if (!controller) {
      controller = HistoryOperationController.createHistoryOperationController({
        sessionId: history.key && history.key.sessionId,
        requestSeq: Math.max(0, requestedId - 1),
        defaultTimeoutMs: 0,
      });
      _historyTestControllerByProjection.set(history, controller);
    }
    return controller.dispatch({
      timelineIdentity: history.key && history.key.timelineIdentity,
      lane: lane,
      mode: mode,
      transport: request.transport || 'websocket',
      cursor: request.cursor || null,
      requestedGeneration: request.requestedGeneration,
      requestedOrderingGeneration: request.requestedOrderingGeneration,
      newCycle: Object.prototype.hasOwnProperty.call(request, 'newCycle')
        ? request.newCycle === true
        : (mode === 'replace' || mode === 'around'),
      timeoutMs: 0,
    }).operation;
  }

  function historyLifecycleItemId(item) {
    if (!item) return '';
    var activityOwner = sessionRuntimeHelpers().activityOwnerId(item);
    if (activityOwner) return 'turn-activity:' + String(activityOwner);
    // The provider UUID is the semantic message identity shared by the live
    // event and its database projection. historyRowUuid identifies a transport
    // row and is only the fallback for records without a provider identity.
    if (item.durableTurnId) return String(item.durableTurnId);
    var direct = item.uuid || item.messageUuid || item.message_uuid || item.id || item.historyRowUuid;
    if (direct) return String(direct);
    return '';
  }

  function historyLifecycleItemVersion(item) {
    if (!item) return 0;
    var value = item.version || item.updatedAt || item.updated_at || item.timestamp
      || item.created_at || item.createdAt || 0;
    var numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    var parsed = Date.parse(String(value || ''));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function historyLifecycleItemSourceRank(source) {
    if (source === 'live') return 30;
    if (source === 'snapshot') return 20;
    return 10;
  }

  function stableHistoryLifecycleValue(value) {
    if (Array.isArray(value)) return value.map(stableHistoryLifecycleValue);
    if (!value || typeof value !== 'object') return value;
    var out = {};
    Object.keys(value).sort().forEach(function(key) {
      out[key] = stableHistoryLifecycleValue(value[key]);
    });
    return out;
  }

  function historyLifecycleItemTieKey(item) {
    try { return JSON.stringify(stableHistoryLifecycleValue(item)); } catch (_) { return String(item || ''); }
  }

  function shouldReplaceHistoryLifecycleItem(existing, incoming, existingMeta, incomingMeta) {
    if (!existing) return true;
    var existingVersion = historyLifecycleItemVersion(existing);
    var incomingVersion = historyLifecycleItemVersion(incoming);
    if (incomingVersion !== existingVersion) return incomingVersion > existingVersion;
    var existingRank = Number(existingMeta && existingMeta.sourceRank || 0);
    var incomingRank = Number(incomingMeta && incomingMeta.sourceRank || 0);
    if (incomingRank !== existingRank) return incomingRank > existingRank;
    return historyLifecycleItemTieKey(incoming) > historyLifecycleItemTieKey(existing);
  }

  function mergeHistoryLifecycleItems(history, items, replace, mode, source) {
    if (!history || !history.canonical) return;
    if (!history.canonical.itemMetaById) history.canonical.itemMetaById = Object.create(null);
    var priorItemsById = history.canonical.itemsById;
    var priorMetaById = history.canonical.itemMetaById;
    if (replace) {
      history.canonical.itemsById = Object.create(null);
      history.canonical.itemMetaById = Object.create(null);
      history.canonical.orderedIds = [];
    }
    var incomingIds = [];
    (Array.isArray(items) ? items : []).forEach(function(item) {
      var itemId = sessionRuntimeHelpers().resolveCanonicalItemIdentity(history.canonical, item, historyLifecycleItemId);
      if (!itemId) return;
      var wasKnown = Object.prototype.hasOwnProperty.call(history.canonical.itemsById, itemId);
      var existing = wasKnown ? history.canonical.itemsById[itemId] : priorItemsById[itemId];
      var existingMeta = wasKnown
        ? history.canonical.itemMetaById[itemId]
        : priorMetaById[itemId];
      var incomingMeta = { source: source || 'seed', sourceRank: historyLifecycleItemSourceRank(source) };
      var useIncoming = shouldReplaceHistoryLifecycleItem(existing, item, existingMeta, incomingMeta);
      var selected = useIncoming ? item : existing;
      var selectedMeta = useIncoming ? incomingMeta : (existingMeta || incomingMeta);
      if (!wasKnown) {
        incomingIds.push(itemId);
        history.canonical.orderedIds.push(itemId);
      }
      // the surviving twin
      // inherits the durable twin's ordering identity in place (upsert-by-uuid, existing
      // identity merge extended — no parallel merge); a still-keyless 'live'-source row is
      // stamped so it has a defined place after every durable row.
      reconcileTranscriptOrderIdentity(selected, useIncoming ? existing : item);
      if (source === 'live') stampLiveTranscriptRow(null, selected);
      history.canonical.itemsById[itemId] = selected;
      history.canonical.itemMetaById[itemId] = selectedMeta;
    });
    if (!replace && mode === 'prepend' && incomingIds.length > 0) {
      var incomingSet = Object.create(null);
      incomingIds.forEach(function(itemId) { incomingSet[itemId] = true; });
      history.canonical.orderedIds = incomingIds.concat(history.canonical.orderedIds.filter(function(itemId) {
        return !incomingSet[itemId];
      }));
    }
    // The canonical sort now uses compareTranscriptOrder, so an unkeyed live row sinks below
    // every durable row regardless of the order pages/pushes arrived in (Array#sort is
    // stable, so keyless rows keep their relative order — counter semantics hold).
    // Kill switch OFF restores the exact historyIndex-only comparator.
    var orderAuthorityOn = ctmConvOrderAuthorityClientEnabled();
    history.canonical.orderedIds.sort(function(leftId, rightId) {
      var left = history.canonical.itemsById[leftId] || {};
      var right = history.canonical.itemsById[rightId] || {};
      if (orderAuthorityOn) return compareTranscriptOrder(left, right);
      var leftIndex = Number(left.historyIndex);
      var rightIndex = Number(right.historyIndex);
      if (Number.isFinite(leftIndex) && Number.isFinite(rightIndex) && leftIndex !== rightIndex) {
        return leftIndex - rightIndex;
      }
      return 0;
    });
    // passive telemetry only — reports (does not
    // fix) the canonical-order inversion this comparator's historyIndex-ONLY tie-break can
    // leave behind when an item lacks historyIndex (e.g. a live-pushed row).
    reportTranscriptOrderInversionsIfAny(history.canonical.orderedIds.map(function(itemId) {
      return history.canonical.itemsById[itemId];
    }));
  }

  // the single funnel every 'replace' history apply passes through before it
  // wipes the canonical store (resetHistoryProjectionInPlace, below). A replace page that
  // is bigger-but-OLDER than what is already rendered — e.g. a non-authoritative refetch
  // racing a live event — must not erase items strictly newer than anything the incoming
  // page proves it saw. Only identity-bearing canonical items qualify (anonymous progress
  // noise has no identity and is intentionally left droppable).
  function collectHistoryLifecycleReplacePreservation(history, incomingItems) {
    return sessionRuntimeHelpers().collectHistoryReplacePreservation(history, incomingItems, {
      identityOf: historyLifecycleItemId,
      isCompleted: isCompletedTurnActivityMessage,
    });
  }

  function normalizeHistoryLifecycleCoverage(envelope) {
    var incoming = envelope && envelope.coverage && typeof envelope.coverage === 'object'
      ? envelope.coverage : {};
    var gaps = Array.isArray(incoming.gaps) ? incoming.gaps.filter(Boolean) : [];
    var olderCursor = incoming.olderCursor || envelope.olderCursor || null;
    var newerCursor = incoming.newerCursor || envelope.newerCursor || null;
    var authoritative = incoming.authoritative === true;
    var complete = authoritative && incoming.complete === true && !olderCursor && !newerCursor && gaps.length === 0;
    var level = String(incoming.level || '');
    if (gaps.length) level = 'gapped';
    else if (complete) level = 'complete';
    else if (level !== 'tail') level = 'tail';
    return {
      level: level,
      authoritative: authoritative,
      complete: complete,
      generation: Math.max(0, Number(incoming.generation
        || envelope.timeline && envelope.timeline.generation
        || envelope.projection && envelope.projection.epoch
        || 0)),
      orderingGeneration: Math.max(0, Number(incoming.orderingGeneration
        || envelope.projection && envelope.projection.orderingEpoch
        || 0)),
      lowerBound: incoming.lowerBound || null,
      upperBound: incoming.upperBound || null,
      olderCursor: olderCursor,
      newerCursor: newerCursor,
      gaps: gaps,
      catchingUp: incoming.catchingUp === true,
      lag: incoming.lag && typeof incoming.lag === 'object'
        ? { bytes: Number(incoming.lag.bytes) || 0, seconds: Number(incoming.lag.seconds) || 0 }
        : null,
    };
  }

  function historyTimelineIdentityKey(value) {
    if (value == null || value === '') return '';
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value); } catch (_) { return String(value); }
  }

  function mergeHistoryLifecycleCoverage(current, incoming, mode) {
    current = current || {};
    incoming = incoming || {};
    mode = String(mode || 'replace');
    var currentGeneration = Math.max(0, Number(current.generation || 0));
    var incomingGeneration = Math.max(0, Number(incoming.generation || 0));
    if (!current.authoritative || incomingGeneration > currentGeneration) return incoming;
    if (incomingGeneration < currentGeneration) return current;
    if (!incoming.authoritative) {
      var observedGaps = [];
      (Array.isArray(current.gaps) ? current.gaps : []).concat(
        Array.isArray(incoming.gaps) ? incoming.gaps : []
      ).forEach(function(gap) {
        var gapKey = historyTimelineIdentityKey(gap);
        if (!observedGaps.some(function(existing) {
          return historyTimelineIdentityKey(existing) === gapKey;
        })) observedGaps.push(gap);
      });
      if (!observedGaps.length) return current;
      return {
        level: 'gapped',
        authoritative: current.authoritative === true,
        complete: false,
        generation: currentGeneration,
        orderingGeneration: Math.max(
          Number(current.orderingGeneration || 0),
          Number(incoming.orderingGeneration || 0)
        ),
        lowerBound: current.lowerBound || incoming.lowerBound || null,
        upperBound: current.upperBound || incoming.upperBound || null,
        olderCursor: incoming.olderCursor || current.olderCursor || null,
        newerCursor: incoming.newerCursor || current.newerCursor || null,
        gaps: observedGaps,
      };
    }
    if (incoming.complete && incoming.authoritative && mode === 'replace') return incoming;
    if (current.complete && current.authoritative) return current;

    var gaps = [];
    (Array.isArray(current.gaps) ? current.gaps : []).concat(
      Array.isArray(incoming.gaps) ? incoming.gaps : []
    ).forEach(function(gap) {
      var key = historyTimelineIdentityKey(gap);
      if (!gaps.some(function(existing) { return historyTimelineIdentityKey(existing) === key; })) gaps.push(gap);
    });
    var prepend = mode === 'prepend';
    var append = mode === 'append' || mode === 'newer';
    return {
      level: gaps.length ? 'gapped' : 'tail',
      authoritative: current.authoritative === true && incoming.authoritative === true,
      complete: false,
      generation: Math.max(currentGeneration, incomingGeneration),
      orderingGeneration: Math.max(
        Number(current.orderingGeneration || 0),
        Number(incoming.orderingGeneration || 0)
      ),
      lowerBound: prepend ? (incoming.lowerBound || current.lowerBound) : (current.lowerBound || incoming.lowerBound),
      upperBound: append ? (incoming.upperBound || current.upperBound) : (current.upperBound || incoming.upperBound),
      olderCursor: prepend ? incoming.olderCursor : current.olderCursor,
      newerCursor: append ? incoming.newerCursor : current.newerCursor,
      gaps: gaps,
    };
  }

  function rejectHistoryLifecycleRequest(history, controller, ticket, request, code, markStale) {
    if (controller && ticket) controller.settle(ticket, { status: 'failed', reason: code });
    if (markStale) {
      history.lastError = { code: code, recoverable: true };
      history.freshness = { state: 'stale', observedAt: Date.now() };
    }
    return { applied: false, reason: code, operation: request || null };
  }

  function resetHistoryProjectionInPlace(history, timeline) {
    history.key.timelineIdentity = timeline && timeline.identity != null
      ? timeline.identity : history.key.timelineIdentity;
    history.canonical = {
      itemsById: Object.create(null),
      itemMetaById: Object.create(null),
      orderedIds: [],
    };
    history.coverage = {
      level: 'unobserved', authoritative: false, complete: false, generation: 0,
      orderingGeneration: 0,
      lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null, gaps: [],
    };
    history.freshness = { state: 'unknown', observedAt: null };
    history.lastError = null;
    return history;
  }

  function snapshotHistoryProjection(history) {
    return {
      key: Object.assign({}, history.key),
      canonical: {
        itemsById: Object.assign(Object.create(null), history.canonical.itemsById),
        itemMetaById: Object.assign(Object.create(null), history.canonical.itemMetaById),
        orderedIds: history.canonical.orderedIds.slice(),
      },
      coverage: Object.assign({}, history.coverage, {
        gaps: Array.isArray(history.coverage.gaps) ? history.coverage.gaps.slice() : [],
      }),
      freshness: Object.assign({}, history.freshness),
      lastError: history.lastError ? Object.assign({}, history.lastError) : null,
    };
  }

  function restoreHistoryProjection(history, snapshot) {
    history.key = snapshot.key;
    history.canonical = snapshot.canonical;
    history.coverage = snapshot.coverage;
    history.freshness = snapshot.freshness;
    history.lastError = snapshot.lastError;
  }

  function applyHistoryLifecycleEnvelope(history, envelope, admission, operationContext) {
    if (!history || !envelope) return { applied: false, reason: 'invalid_envelope' };
    var sessionId = String(envelope.sessionId || envelope.id || '');
    if (history.key.sessionId && sessionId && history.key.sessionId !== sessionId) {
      return { applied: false, reason: 'session_mismatch' };
    }
    var controller = operationContext && operationContext.controller;
    var ticket = operationContext && operationContext.ticket;
    var request = operationContext && operationContext.operation;
    if (!request) {
      controller = _historyTestControllerByProjection.get(history);
      var owned = controller && controller.admit(envelope);
      if (!owned || !owned.accepted) return {
        applied: false,
        reason: owned ? owned.reason : 'request_unknown',
        operation: owned && owned.operation || null,
      };
      request = owned.operation;
      ticket = owned.ticket;
    }
    var mode = request.mode;
    if (admission && admission.accepted === false) {
      return rejectHistoryLifecycleRequest(
        history,
        controller,
        ticket,
        request,
        String(admission.reason || 'admission_rejected'),
        false
      );
    }
    var hasRequestedCursor = !!(envelope.request && Object.prototype.hasOwnProperty.call(
      envelope.request,
      'requestedCursor'
    ));
    var requestedCursor = hasRequestedCursor ? envelope.request.requestedCursor : null;
    if (hasRequestedCursor && String(request.cursor || '') !== String(requestedCursor || '')) {
      return rejectHistoryLifecycleRequest(
        history, controller, ticket, request, 'cursor_mismatch', false
      );
    }
    var identity = envelope.timeline && envelope.timeline.identity != null
      ? envelope.timeline.identity : envelope.timelineIdentity;
    var currentIdentity = historyTimelineIdentityKey(history.key.timelineIdentity);
    var incomingIdentity = historyTimelineIdentityKey(identity);
    if (currentIdentity && incomingIdentity && currentIdentity !== incomingIdentity) {
      return rejectHistoryLifecycleRequest(
        history, controller, ticket, request, 'timeline_mismatch', true
      );
    }
    var coverage = normalizeHistoryLifecycleCoverage(envelope);
    var currentGeneration = Math.max(0, Number(history.coverage.generation || 0));
    var currentOrderingGeneration = Math.max(0, Number(history.coverage.orderingGeneration || 0));
    var requestedOrderingGeneration = Math.max(0, Number(request.requestedOrderingGeneration || 0));
    if (request.requestedGeneration && coverage.generation
        && coverage.generation < request.requestedGeneration) {
      return rejectHistoryLifecycleRequest(
        history, controller, ticket, request, 'generation_stale', true
      );
    }
    if (coverage.generation && currentGeneration && coverage.generation < currentGeneration) {
      return rejectHistoryLifecycleRequest(
        history, controller, ticket, request, 'generation_stale', true
      );
    }
    // once the ordering generation is established on both sides and UNCHANGED, a served
    // append/prepend whose raw (projection-epoch) generation advanced is an admitted page,
    // not a stale one — `epochAdvanced: true` moves this counter without moving row order.
    // The ordering-generation check just below is the real staleness gate for that case.
    var orderingGenerationKnown = requestedOrderingGeneration > 0 && coverage.orderingGeneration > 0;
    var orderingGenerationUnchanged = orderingGenerationKnown
      && coverage.orderingGeneration === requestedOrderingGeneration;
    if (mode !== 'replace' && coverage.generation && request.requestedGeneration
        && coverage.generation !== request.requestedGeneration
        && !orderingGenerationUnchanged) {
      return rejectHistoryLifecycleRequest(
        history, controller, ticket, request, 'generation_changed', true
      );
    }
    if (coverage.orderingGeneration && requestedOrderingGeneration
        && coverage.orderingGeneration < requestedOrderingGeneration) {
      return rejectHistoryLifecycleRequest(
        history, controller, ticket, request, 'ordering_generation_stale', true
      );
    }
    if (coverage.orderingGeneration && currentOrderingGeneration
        && coverage.orderingGeneration < currentOrderingGeneration) {
      return rejectHistoryLifecycleRequest(
        history, controller, ticket, request, 'ordering_generation_stale', true
      );
    }
    if (mode !== 'replace' && coverage.orderingGeneration && requestedOrderingGeneration
        && coverage.orderingGeneration !== requestedOrderingGeneration) {
      return rejectHistoryLifecycleRequest(
        history, controller, ticket, request, 'ordering_generation_changed', true
      );
    }
    if (mode === 'prepend' && request.cursor && coverage.olderCursor === request.cursor
        && (!Array.isArray(envelope.items) || envelope.items.length === 0)) {
      return rejectHistoryLifecycleRequest(
        history, controller, ticket, request, 'cursor_not_advanced', true
      );
    }
    if ((Array.isArray(envelope.items) ? envelope.items : []).some(function(item) {
      return !historyLifecycleItemId(item);
    })) {
      return rejectHistoryLifecycleRequest(
        history, controller, ticket, request, 'stable_identity_missing', true
      );
    }

    var result = envelope.result && typeof envelope.result === 'object'
      ? envelope.result : { status: envelope.degraded ? 'degraded' : 'ok', reason: envelope.degradedReason || '' };
    var resultStatus = String(result.status || 'ok');
    var errorCode = resultStatus === 'ok' ? '' : String(result.reason || resultStatus);

    if (resultStatus === 'unavailable') {
      history.lastError = { code: errorCode || 'unavailable', recoverable: true };
      history.freshness = { state: 'stale', observedAt: Date.now() };
      if (controller && ticket) {
        controller.settle(ticket, { status: 'failed', reason: errorCode || 'unavailable' });
      }
      return { applied: true, reason: 'unavailable_preserved', operation: request };
    }

    var generationAdvanced = coverage.generation > currentGeneration;
    // a served append/prepend page's ordering generation was already proven UNCHANGED
    // by the checks above by the time we get here — an `epochAdvanced: true` page only moved
    // the raw generation counter, not row order, so it must merge additively, not blow away
    // everything the client already holds. That relaxation is scoped to "ordering generation
    // established on both sides and unchanged" — an old server that never sends
    // orderingEpoch (coverage.orderingGeneration or currentOrderingGeneration stays 0) has
    // proven nothing about row order, so it keeps the original destructive reset. Only a
    // `replace` page, or an append/prepend whose ordering generation genuinely moved (or was
    // never established), is a destructive generation change.
    var mergeOrderingGenerationKnown = coverage.orderingGeneration > 0 && currentOrderingGeneration > 0;
    var orderingGenerationChanged = mergeOrderingGenerationKnown
      && coverage.orderingGeneration !== currentOrderingGeneration;
    var destructiveGenerationChange = mode === 'replace'
      || !mergeOrderingGenerationKnown
      || orderingGenerationChanged;
    if (!currentIdentity && identity != null) history.key.timelineIdentity = identity;
    // capture what a destructive replace-reset is about to wipe BEFORE wiping it —
    // identity-bearing items strictly newer than anything the incoming page proves it saw. An AUTHORITATIVE page supersedes a generation-0 store too — a source/fold "syncing" page reports generation 0, so the v2 page that follows it must replace, not append; a non-authoritative catch-up page still must not wipe cached rows.
    var replacePreservedItems = (mode === 'replace' && generationAdvanced && (currentGeneration > 0 || coverage.authoritative === true))
      ? collectHistoryLifecycleReplacePreservation(history, envelope.items)
      : [];
    if (generationAdvanced && (currentGeneration > 0 || coverage.authoritative === true) && destructiveGenerationChange) {
      resetHistoryProjectionInPlace(history, envelope.timeline || { identity: identity });
    }
    mergeHistoryLifecycleItems(history, envelope.items, false, mode, 'snapshot');
    if (replacePreservedItems.length) {
      // Re-append in their original (already chronological) order, source-ranked below
      // 'snapshot' so a real page win never loses to a preserved stand-in for the same id.
      mergeHistoryLifecycleItems(history, replacePreservedItems, false, 'append', 'preserved');
    }

    history.coverage = mergeHistoryLifecycleCoverage(history.coverage, coverage, mode);
    // a catching-up frame is a lifecycle state, not staleness — track lag/streak
    // here so stall check (driven by the existing 1s liveness tick) has evidence
    // across frames, and reset the whole state on the first settled/no-error frame.
    // A STALE-LANE page (a real miss) is never a catch-up
    // frame however it echoes `catchingUp`, and leaves history.catchUp untouched. The real
    // envelope keeps status 'degraded' for a FRESH-lane catch-up page too (not settled yet)
    // and marks it `transient:true`; a stale-lane page is `degraded:true` so it never is.
    var isCatchingUpFrame = coverage.catchingUp === true && (result.transient === true || resultStatus !== 'degraded');
    if (isCatchingUpFrame) {
      var frameLag = coverage.lag || { bytes: 0, seconds: 0 };
      var frameLagBytes = Number(frameLag.bytes) || 0;
      var previousCatchUp = history.catchUp || createHistoryCatchUpState();
      // Only a frame with real (>0) lag can extend a non-shrinking streak; a lag-0
      // frame (or a shrink from the previous frame) resets the streak to 0.
      var lagShrunk = frameLagBytes <= 0
        || (previousCatchUp.active === true && frameLagBytes < previousCatchUp.lagBytes);
      history.catchUp = {
        active: true,
        lagBytes: frameLagBytes,
        lagSeconds: Number(frameLag.seconds) || 0,
        sinceMs: previousCatchUp.sinceMs || Date.now(),
        frames: (previousCatchUp.frames || 0) + 1,
        lastLagBytes: previousCatchUp.lagBytes || 0,
        stalled: previousCatchUp.stalled === true,
        nonShrinkingFrames: lagShrunk ? 0 : (previousCatchUp.nonShrinkingFrames || 0) + 1,
      };
    } else if (resultStatus === 'ok') {
      history.catchUp = createHistoryCatchUpState();
    }
    var freshness = envelope.timeline && envelope.timeline.freshness;
    history.freshness = {
      state: isCatchingUpFrame
        ? 'catching_up'
        : (resultStatus === 'degraded' ? 'stale' : String(freshness || 'fresh')),
      observedAt: Number(envelope.timeline && envelope.timeline.observedAt || Date.now()),
    };
    history.lastError = resultStatus === 'degraded'
      ? { code: errorCode || 'degraded', recoverable: true }
      : null;
    var pendingOperationsFenced = 0;
    if (controller && ticket) {
      controller.settle(ticket, {
        status: resultStatus === 'ok' ? 'succeeded' : 'failed',
        reason: result.reason || resultStatus,
      });
      if (generationAdvanced && currentGeneration > 0 && destructiveGenerationChange) {
        pendingOperationsFenced = controller.beginTimelineGeneration(
          envelope.timeline || { identity: identity }
        ).superseded.length;
      }
    }
    return {
      applied: true,
      reason: resultStatus,
      operation: request,
      generationReset: generationAdvanced && currentGeneration > 0 && destructiveGenerationChange,
      previousGeneration: currentGeneration,
      nextGeneration: coverage.generation,
      previousTimelineIdentity: currentIdentity,
      nextTimelineIdentity: incomingIdentity || currentIdentity,
      pendingOperationsFenced: pendingOperationsFenced,
    };
  }

  function applyHistoryLifecycleEvent(history, event) {
    if (!history || !event || !event.item) return { applied: false, reason: 'invalid_event' };
    var currentIdentity = historyTimelineIdentityKey(history.key.timelineIdentity);
    var incomingIdentity = historyTimelineIdentityKey(event.timelineIdentity);
    if (currentIdentity && incomingIdentity && currentIdentity !== incomingIdentity) {
      return { applied: false, reason: 'timeline_mismatch' };
    }
    var generation = Math.max(0, Number(event.generation || 0));
    if (generation && history.coverage.generation && generation < history.coverage.generation) {
      return { applied: false, reason: 'generation_stale' };
    }
    if (!historyLifecycleItemId(event.item)) {
      return { applied: false, reason: 'stable_identity_missing' };
    }
    if (generation > history.coverage.generation && history.coverage.generation > 0) {
      resetHistoryProjectionInPlace(history, { identity: event.timelineIdentity });
    } else if (!currentIdentity && event.timelineIdentity != null) {
      history.key.timelineIdentity = event.timelineIdentity;
    }
    if (generation > history.coverage.generation) {
      history.coverage.generation = generation;
    }
    mergeHistoryLifecycleItems(history, [event.item], false, null, 'live');
    return { applied: true, reason: 'live_event' };
  }

  function deriveHistoryPresentation(history, controller) {
    history = history || createHistoryLifecycle('');
    var itemCount = history.canonical && Array.isArray(history.canonical.orderedIds)
      ? history.canonical.orderedIds.length : 0;
    controller = controller || _historyTestControllerByProjection.get(history);
    var pendingLanes = {
      history: !!(controller && controller.isLanePending('history')),
      older: !!(controller && controller.isLanePending('older')),
      newer: !!(controller && controller.isLanePending('newer')),
    };
    var pending = pendingLanes.history || pendingLanes.older || pendingLanes.newer;
    function view(mode, stale) {
      return {
        mode: mode,
        stale: stale === true,
        pending: pending,
        pendingLanes: pendingLanes,
        loadingEarlier: pendingLanes.older,
        checkingNewer: pendingLanes.history || pendingLanes.newer,
      };
    }
    if (itemCount > 0) {
      // a live generation bump ('catching_up') is not staleness — only a real
      // stale/degraded freshness state or an outstanding error marks content presentation stale.
      return view('content', history.freshness.state === 'stale' || !!history.lastError);
    }
    var coverage = history.coverage || {};
    if (coverage.authoritative === true && coverage.complete === true
        && !coverage.olderCursor && !coverage.newerCursor
        && (!Array.isArray(coverage.gaps) || coverage.gaps.length === 0)) {
      return view('empty', false);
    }
    if (history.lastError && !pending) return view('error', true);
    if (coverage.level === 'gapped') return view('gap', true);
    return view(pending ? 'loading' : 'unobserved', false);
  }

  function historyPresentationForSession(id, ws) {
    var history = ensureHistoryLifecycle(id, ws);
    return deriveHistoryPresentation(history, ensureHistoryOperationController(id, ws));
  }

  function historyCoverageTelemetryValue(history) {
    var coverage = history && history.coverage || {};
    return [
      String(coverage.level || 'unobserved'),
      coverage.authoritative === true ? 'authoritative' : 'non_authoritative',
      coverage.complete === true ? 'complete' : 'partial',
      String(Math.max(0, Number(coverage.generation || 0))),
    ].join(':');
  }

  function historyLifecycleSessionHash(value) {
    var input = String(value || '');
    var hash = 2166136261;
    for (var index = 0; index < input.length; index++) {
      hash ^= input.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return ('00000000' + (hash >>> 0).toString(16)).slice(-8);
  }

  function historyProtocolToken(value) {
    return String(value || '').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 80);
  }

  function recordHistoryProtocolEvent(id, ws, event, details) {
    var safeDetails = details && typeof details === 'object' ? details : {};
    var entry = {
      event: historyProtocolToken(event || 'history_protocol_event'),
      sessionIdHash: historyLifecycleSessionHash(id),
      requestId: Math.max(0, Number(safeDetails.requestId || 0)),
      cycleId: Math.max(0, Number(safeDetails.cycleId || 0)),
      lane: historyProtocolToken(safeDetails.lane),
      mode: historyProtocolToken(safeDetails.mode),
      transport: historyProtocolToken(safeDetails.transport),
      reason: historyProtocolToken(safeDetails.reason),
      requestIdClass: historyProtocolToken(safeDetails.requestIdClass),
      contractVersion: Math.max(0, Number(safeDetails.contractVersion || 0)),
      previousRequestId: Math.max(0, Number(safeDetails.previousRequestId || 0)),
      nextRequestId: Math.max(0, Number(safeDetails.nextRequestId || 0)),
      durationMs: Math.max(0, Number(safeDetails.durationMs || 0)),
      rowCount: Math.max(0, Number(safeDetails.rowCount || 0)),
      coverageResult: historyProtocolToken(safeDetails.coverageResult),
      generationDelta: Number.isFinite(Number(safeDetails.generationDelta))
        ? Number(safeDetails.generationDelta) : null,
      cursorComparison: historyProtocolToken(safeDetails.cursorComparison),
      legacyPending: safeDetails.legacyPending === true,
      derivedPending: safeDetails.derivedPending === true,
      pendingLanes: Array.isArray(safeDetails.pendingLanes)
        ? safeDetails.pendingLanes.map(String).filter(function(lane) {
          return lane === 'history' || lane === 'older' || lane === 'newer';
        })
        : [],
      activeRepairPresent: safeDetails.activeRepairPresent === true,
      oldGeneration: Math.max(0, Number(safeDetails.oldGeneration || 0)),
      newGeneration: Math.max(0, Number(safeDetails.newGeneration || 0)),
      oldIdentityHash: historyProtocolToken(safeDetails.oldIdentityHash),
      newIdentityHash: historyProtocolToken(safeDetails.newIdentityHash),
      pendingOperationsFenced: Math.max(0, Number(safeDetails.pendingOperationsFenced || 0)),
      terminalCount: Math.max(0, Number(safeDetails.terminalCount || 0)),
      pendingCount: Math.max(0, Number(safeDetails.pendingCount || 0)),
      deadlineCount: Math.max(0, Number(safeDetails.deadlineCount || 0)),
      orphanDeadlineCount: Math.max(0, Number(safeDetails.orphanDeadlineCount || 0)),
      observedAt: Date.now(),
    };
    var events = window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS;
    if (!Array.isArray(events)) events = [];
    events.push(entry);
    if (events.length > 200) events.splice(0, events.length - 200);
    window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS = events;
    try {
      send({ type: 'client-diag', event: 'memda-history-protocol', details: entry });
    } catch (error) {
      if (window.ClientErrors && typeof window.ClientErrors.report === 'function') {
        window.ClientErrors.report('memda-history-protocol-telemetry', error, {
          sessionIdHash: entry.sessionIdHash,
        });
      }
    }
    return entry;
  }

  function recordHistoryLifecycleTelemetry(id, ws, applyDecision) {
    if (window.CTM_MEMDA_HISTORY_LIFECYCLE_SHADOW === false || !ws) return null;
    var history = ensureHistoryLifecycle(id, ws);
    var canonical = deriveHistoryPresentation(
      history, ensureHistoryOperationController(id, ws)
    );
    var beforePresentation = applyDecision && applyDecision.presentationBefore
      ? applyDecision.presentationBefore : canonical;
    var request = applyDecision && applyDecision.request || null;
    if (request) {
      request = ensureHistoryOperationController(id, ws).operation(request.requestId) || request;
    }
    var now = Date.now();
    var event = {
      sessionIdHash: historyLifecycleSessionHash(id),
      requestId: request ? request.requestId : Number(ws.historyRequestId || 0),
      mode: request ? request.mode : 'replace',
      requestedCursorPresent: !!(request && request.cursor),
      requestedGeneration: request ? Math.max(0, Number(request.requestedGeneration || 0)) : 0,
      requestedOrderingGeneration: request
        ? Math.max(0, Number(request.requestedOrderingGeneration || 0))
        : 0,
      timelineGeneration: Math.max(0, Number(history.coverage && history.coverage.generation || 0)),
      coverageBefore: String(applyDecision && applyDecision.coverageBefore || 'unknown'),
      coverageAfter: historyCoverageTelemetryValue(history),
      freshnessBefore: String(applyDecision && applyDecision.freshnessBefore || 'unknown'),
      freshnessAfter: String(history.freshness && history.freshness.state || 'unknown'),
      requestDurationMs: request && request.startedAt ? Math.max(0, now - request.startedAt) : null,
      indicatorShown: !!(ws._historyLifecycleIndicator && ws._historyLifecycleIndicator.shown),
      indicatorVisibleMs: ws._historyLifecycleIndicator
        ? Math.max(0, Number(ws._historyLifecycleIndicator.visibleMs || 0),
          ws._historyLifecycleIndicator.shownAt
            ? now - Number(ws._historyLifecycleIndicator.shownAt)
            : 0)
        : 0,
      activeSessionAtApply: state.activeSessionId === id,
      applyDecision: String(applyDecision && applyDecision.reason || 'presentation'),
      mismatchReason: canonical.mode === beforePresentation.mode
        ? '' : beforePresentation.mode + '_vs_' + canonical.mode,
      observedAt: now,
    };
    var terminalRecorded = Array.isArray(ws._historyProtocolTerminalRecordedIds)
      ? ws._historyProtocolTerminalRecordedIds : [];
    if (request && request.status !== 'pending'
        && terminalRecorded.indexOf(request.requestId) < 0) {
      terminalRecorded.push(request.requestId);
      if (terminalRecorded.length > 128) terminalRecorded.splice(0, terminalRecorded.length - 128);
      ws._historyProtocolTerminalRecordedIds = terminalRecorded;
      recordHistoryProtocolEvent(id, ws, request.status === 'timed_out'
        ? 'history_request_timed_out' : 'history_request_completed', {
        requestId: request.requestId,
        cycleId: request.cycleId,
        lane: request.lane,
        mode: request.mode,
        transport: request.transport,
        contractVersion: request.contractVersion,
        reason: request.terminalReason || request.errorCode || request.status,
        durationMs: request.startedAt ? Math.max(0, now - request.startedAt) : 0,
        rowCount: history.canonical && history.canonical.orderedIds
          ? history.canonical.orderedIds.length : 0,
        coverageResult: historyCoverageTelemetryValue(history),
      });
    }
    var events = window.__CTM_MEMDA_HISTORY_LIFECYCLE_EVENTS;
    if (!Array.isArray(events)) events = [];
    events.push(event);
    if (events.length > 200) events.splice(0, events.length - 200);
    window.__CTM_MEMDA_HISTORY_LIFECYCLE_EVENTS = events;
    try {
      send({
        type: 'client-diag',
        event: 'memda-history-lifecycle',
        details: event,
      });
    } catch (error) {
      if (window.ClientErrors && typeof window.ClientErrors.report === 'function') {
        window.ClientErrors.report('memda-history-lifecycle-telemetry', error, {
          sessionIdHash: event.sessionIdHash,
        });
      }
    }
    if (request && request.status !== 'pending' && ws._historyLifecycleIndicator
        && Number(ws._historyLifecycleIndicator.requestId || 0) === Number(request.requestId || 0)) {
      ws._historyLifecycleIndicator = null;
    }
    return event;
  }

  function historyGapRepairRequest(history) {
    var gaps = history && history.coverage && Array.isArray(history.coverage.gaps)
      ? history.coverage.gaps : [];
    for (var index = 0; index < gaps.length; index++) {
      var repair = gaps[index] && gaps[index].repair;
      if (!repair || !repair.cursor) continue;
      if (repair.mode === 'prepend') return { mode: 'prepend', before: String(repair.cursor) };
      if (repair.mode === 'newer') return { mode: 'newer', afterCursor: String(repair.cursor) };
    }
    for (var fallbackIndex = 0; fallbackIndex < gaps.length; fallbackIndex++) {
      var gap = gaps[fallbackIndex] || {};
      var boundary = gap.lowerBound || gap.upperBound;
      if (boundary && boundary.messageId) return { mode: 'around', around: String(boundary.messageId) };
    }
    return null;
  }

  // Namespace observation carriers:
  // the shared carrier is resolved at CALL time, so a harness that loads only this file keeps
  // its exact old behaviour and never throws at module init. An absent API is simply no
  // metadata — content, cursors, admission and rendering are never affected.
  function historyObservationFields(source, expectedView) {
    var carrier = window.CTMHistoryViewObservation;
    if (!carrier || typeof carrier.historyViewObservationFields !== 'function') return {};
    var fields = carrier.historyViewObservationFields(source, expectedView);
    return fields && typeof fields === 'object' ? fields : {};
  }

  function historyLifecycleEnvelopeFromMessage(id, msg, items, observations) {
    msg = msg || {};
    var degraded = msg.degraded === true;
    var hasOlder = msg.hasMore === true || !!msg.olderCursor;
    var hasNewer = msg.hasMoreNewer === true || !!msg.newerCursor;
    var mode = String(msg.mode || 'replace');
    var hasCoverageEnvelope = !!(msg.coverage && typeof msg.coverage === 'object');
    var legacyProjectionProven = !hasCoverageEnvelope
      && !!(msg.projection && msg.projection.valid === true);
    var authoritative = (hasCoverageEnvelope || legacyProjectionProven)
      && !degraded && !msg.error && msg.stale !== true && msg.catchingUp !== true;
    var complete = authoritative && mode === 'replace' && !hasOlder && !hasNewer
      && Math.max(0, Number(msg.offset || 0)) === 0;
    // Pre-lifecycle backends do not send `coverage`, but they do send the
    // validated durable projection verdict. Use that proof during an installed-
    // frontend/backend-version overlap. A catching-up frame with no coverage
    // envelope is NOT a gap on its own — only an explicit error, or an empty
    // frame the server admits it can't source, fails closed as a repairable gap.
    var zeroMessages = !Array.isArray(items) || items.length === 0;
    var fallbackGaps = msg.error
      ? [{ reason: String(msg.error) }]
      : (zeroMessages && msg.readiness && msg.readiness.reason === 'source_unavailable'
        ? [{ evidence: 'source_unavailable', reason: 'source_unavailable' }]
        : []);
    var coverage = msg.coverage && typeof msg.coverage === 'object' ? msg.coverage : {
      level: fallbackGaps.length ? 'gapped' : (complete ? 'complete' : 'tail'),
      complete: complete,
      authoritative: authoritative,
      generation: Math.max(0, Number(msg.projection && msg.projection.epoch || 0)),
      orderingGeneration: Math.max(0, Number(msg.projection && msg.projection.orderingEpoch || 0)),
      lowerBound: null,
      upperBound: null,
      olderCursor: msg.olderCursor || null,
      newerCursor: msg.newerCursor || null,
      gaps: fallbackGaps,
      catchingUp: msg.catchingUp === true,
      lag: msg.lag && typeof msg.lag === 'object'
        ? { bytes: Number(msg.lag.bytes) || 0, seconds: Number(msg.lag.seconds) || 0 }
        : null,
    };
    var request = { mode: mode };
    if (msg.request && Object.prototype.hasOwnProperty.call(msg.request, 'requestedCursor')) {
      request.requestedCursor = msg.request.requestedCursor;
    }
    if (msg.request && Object.prototype.hasOwnProperty.call(msg.request, 'requestedGeneration')) {
      request.requestedGeneration = Math.max(0, Number(msg.request.requestedGeneration) || 0);
    }
    if (msg.request && Object.prototype.hasOwnProperty.call(msg.request, 'requestedOrderingGeneration')) {
      request.requestedOrderingGeneration = Math.max(0, Number(msg.request.requestedOrderingGeneration) || 0);
    }
    var envelope = {
      sessionId: id,
      historyRequestId: Number(msg.historyRequestId || 0),
      historyContractVersion: Math.max(0, Number(msg.historyContractVersion || 0)),
      historyCycleId: Math.max(0, Number(msg.historyCycleId || 0)),
      historyMode: msg.historyMode || msg.mode || 'replace',
      requestedCursor: Object.prototype.hasOwnProperty.call(msg, 'requestedCursor')
        ? msg.requestedCursor
        : (msg.request && msg.request.requestedCursor),
      requestedGeneration: Object.prototype.hasOwnProperty.call(msg, 'requestedGeneration')
        ? msg.requestedGeneration
        : (msg.request && msg.request.requestedGeneration),
      requestedOrderingGeneration: Object.prototype.hasOwnProperty.call(
        msg,
        'requestedOrderingGeneration'
      ) ? msg.requestedOrderingGeneration : (msg.request && msg.request.requestedOrderingGeneration),
      request: request,
      timeline: msg.timeline || {
        identity: msg.timelineIdentity || null,
        generation: Math.max(0, Number(coverage.generation || msg.projection && msg.projection.epoch || 0)),
        freshness: msg.catchingUp === true ? 'catching_up' : (msg.stale === true ? 'stale' : 'fresh'),
      },
      coverage: coverage,
      items: Array.isArray(items) ? items : [],
      result: msg.result || {
        status: msg.error && (!items || items.length === 0) ? 'unavailable' : (degraded ? 'degraded' : 'ok'),
        source: msg.source || 'memda-history',
        reason: msg.degradedReason || msg.error || '',
      },
    };
    // Controller incarnation: copied RAW (no coercion, no default) and only when the frame
    // carries the property own. A genuine omission stays omitted -- that is the intentionally
    // unfenced legacy path -- while an explicit own undefined/null/numeric-string stays explicit
    // so the controller registry can refuse it instead of the client normalizing it back onto
    // the live owner.
    if (Object.prototype.hasOwnProperty.call(msg, 'historyControllerInstanceId')) {
      envelope.historyControllerInstanceId = msg.historyControllerInstanceId;
    }
    // The caller's captured, project-generated typed carrier only — never a reread of `msg`
    // here — merged after the controller-instance copy and before the return. A frame mutated by
    // an admission callback after the capture cannot change what this envelope already carries.
    if (observations) Object.assign(envelope, observations);
    return envelope;
  }

  function historyLifecycleCanonicalItems(history) {
    if (!history || !history.canonical) return [];
    return history.canonical.orderedIds.map(function(itemId) {
      return history.canonical.itemsById[itemId];
    }).filter(Boolean);
  }

  function syncHistoryLifecycleProjection(id, ws) {
    var history = ensureHistoryLifecycle(id, ws);
    var view = deriveHistoryPresentation(history, ensureHistoryOperationController(id, ws));
    ws.historyConfirmedEmpty = view.mode === 'empty';
    if (view.mode === 'error') ws.historyStatus = 'error';
    else if (view.mode === 'loading') ws.historyStatus = 'loading';
    else if (view.mode === 'content' || view.mode === 'empty') ws.historyStatus = 'loaded';
    else ws.historyStatus = 'idle';
    return view;
  }

  function failHistoryLifecycle(id, ws, requestId, mode, reason, terminalStatus) {
    var history = ensureHistoryLifecycle(id, ws);
    var controller = ensureHistoryOperationController(id, ws);
    var transition = terminalStatus === 'timed_out'
      ? controller.timeout(requestId)
      : controller.fail(requestId, String(reason || 'unavailable'));
    if (!transition.changed) return false;
    history.lastError = { code: String(reason || 'unavailable'), recoverable: true };
    history.freshness = { state: 'stale', observedAt: Date.now() };
    return true;
  }

  function historyStatusForSession(id, ws) {
    var s = state.sessions.get(id);
    if (_hasRenderableMessages(ws)) return 'loaded';
    var presentation = historyPresentationForSession(id, ws);
    if (presentation.mode === 'empty' || presentation.mode === 'content') return 'loaded';
    if (presentation.mode === 'error') return 'error';
    if (presentation.mode === 'loading') return 'loading';
    if (ws && ws.historyStatus === 'error') return 'error';
    if ((ws && ws.historyStatus === 'loaded') || (s && s._memdaHistoryLoaded)) return 'loaded';
    return 'idle';
  }
  function markHistoryLoading(id, reason) {
    var s = state.sessions.get(id);
    var ws = getState(id);
    if (!s || !ws) return false;
    ws.historyStatus = 'loading';
    ws.historyRequestedAt = Date.now();
    ws.historyLoadReason = reason || 'attach';
    s._memdaHistoryRequested = true;
    s._memdaHistoryRequestedAt = ws.historyRequestedAt;
    s._memdaHistoryRequestSeq = Number(ws.historyRequestSeq || 0);
    s._memdaHistoryLoading = true;
    s._memdaHistoryLoaded = false;
    var messagesArea = document.getElementById('memda-messages-' + id);
    if (messagesArea && !_hasRenderableMessages(ws)) {
      _renderEmptyStateChipsIfNeeded(id, messagesArea);
    }
    updateHeaderStats(id);
    return true;
  }

  function shouldRequestHistory(id, opts) {
    opts = opts || {};
    var s = state.sessions.get(id);
    var ws = getState(id);
    if (!s || !ws) return false;
    if (opts.force === true) return true;
    if (_hasRenderableMessages(ws)) return false;
    var controller = ensureHistoryOperationController(id, ws);
    if (controller && controller.isLanePending('history')) return false;
    if (ws.historyStatus === 'loaded' || s._memdaHistoryLoaded) return false;
    var requested = !!s._memdaHistoryRequested;
    if (!requested) return true;
    var requestedAt = Number(ws.historyRequestedAt || s._memdaHistoryRequestedAt || 0);
    if (!requestedAt) return true;
    return Date.now() - requestedAt >= HISTORY_RETRY_AFTER_MS;
  }

  function durableHistoryWatermark(ws) {
    if (!ws) return '';
    var known = Array.isArray(ws._durableHistoryRows) && ws._durableHistoryRows.length
      ? ws._durableHistoryRows
      : (Array.isArray(ws.auditMessages) ? ws.auditMessages : ws.messages);
    for (var index = (known || []).length - 1; index >= 0; index--) {
      if (known[index] && known[index].historyRowUuid) {
        return String(known[index].historyRowUuid);
      }
    }
    return '';
  }

  function clearWsRequestDeadline(ws, key) {
    if (!ws || !ws._requestDeadlines || !ws._requestDeadlines[key]) return false;
    clearTimeout(ws._requestDeadlines[key].timer);
    delete ws._requestDeadlines[key];
    return true;
  }

  function wsRequest(id, key, payload, timeoutMs, onTimeout) {
    var ws = getState(id);
    if (!ws) return false;
    var controller = ws.historyOperationController;
    clearWsRequestDeadline(ws, key);
    var timer = setTimeout(function() {
      if (!ownsHistorySessionOwner(id, ws, controller)) return;
      if (!ws._requestDeadlines || ws._requestDeadlines[key] !== entry) return;
      if (entry.timer !== timer) return;
      delete ws._requestDeadlines[key];
      onTimeout(ws, entry);
    }, timeoutMs);
    var entry = {
      timer: timer,
      requestId: Number(payload && (payload.historyRequestId || payload.requestId) || 0),
      mode: String(payload && payload.mode || 'replace'),
      startedAt: Date.now(),
      type: String(payload && payload.type || ''),
    };
    ws._requestDeadlines[key] = entry;
    if (send(payload) === false) {
      clearWsRequestDeadline(ws, key);
      onTimeout(ws, ws._requestDeadlines[key] || {
        requestId: Number(payload && payload.historyRequestId || 0),
        startedAt: Date.now(),
        sendDropped: true,
      });
      return false;
    }
    return true;
  }

  function historyUnavailableCopy(reason) {
    var copy = {
      pool_paused: 'History loading is paused while the server is under pressure.',
      breaker_open: 'History loading is recovering from repeated read failures.',
      pool_timeout: 'History storage did not answer before this request expired.',
      meta_unavailable: 'Conversation metadata is temporarily unavailable.',
      budget_exhausted: 'The history read could not finish inside the request deadline.',
      freshness_gate: 'The newest conversation rows are still syncing.',
      not_memda_session: 'This session no longer has a Memda history source.',
      internal_error: 'The server could not prepare this conversation history.',
      canonical_reader_unavailable: 'The server is catching up after a restart. Retrying…', unknown_miss: 'The newest rows could not be confirmed fresh; showing what is available.',
    };
    return copy[reason] || 'The request did not complete. Your existing messages are unchanged.';
  }

  function scheduleHistoryAutoRetry(id, reason) {
    var ws = getState(id);
    if (!ws || ws._historyAutoRetryTimer || Number(ws._historyAutoRetryAttempts || 0) >= MEMDA_HISTORY_AUTO_RETRY_MAX) return;
    var controller = ws.historyOperationController;
    var timer = setTimeout(function() {
      if (!ownsHistorySessionOwner(id, ws, controller)) return;
      if (ws._historyAutoRetryTimer !== timer) return;
      ws._historyAutoRetryTimer = 0;
      if (ws.historyStatus !== 'error' && !ws._historyDegraded) return;
      ws._historyAutoRetryAttempts = Number(ws._historyAutoRetryAttempts || 0) + 1;
      requestHistory(id, 'history-auto-retry:' + String(reason || 'unavailable'), { force: true });
    }, MEMDA_HISTORY_AUTO_RETRY_MS);
    ws._historyAutoRetryTimer = timer;
  }

  function presentHistoryUnavailable(id, ws, reason, errorText, mode) {
    var s = state.sessions.get(id);
    ws.historyStatus = 'error';
    ws.historyDegradedReason = reason || 'internal_error';
    ws.historyError = errorText || historyUnavailableCopy(ws.historyDegradedReason);
    ws._historyDegraded = true;
    var lane = historyLifecycleRequestLane(mode);
    if (lane === 'history') ws._historyCursorRecoveryPending = false;
    if (s) {
      s._memdaHistoryLoading = false;
      s._memdaHistoryLoaded = _hasRenderableMessages(ws);
    }
    renderSession(id);
    scheduleHistoryAutoRetry(id, reason);
  }

  function markHistoryUnavailable(id, ws, requestId, mode, reason, errorText, terminalStatus) {
    if (!failHistoryLifecycle(
      id, ws, requestId, mode, reason || 'internal_error', terminalStatus
    )) return false;
    presentHistoryUnavailable(id, ws, reason, errorText, mode);
    return true;
  }

  async function fetchHistoryFallbackHttp(id, reason, originatingRequestId) {
    if (window.CTM_MEMDA_HISTORY_HTTP_FALLBACK === false) return false;
    var ws = getState(id);
    if (!ws || ws._historyFallbackInFlight || Number(ws._historyFallbackFailures || 0) >= 2) return false;
    var attemptKey = String(originatingRequestId || ws.historyRequestId || 0);
    if (ws._historyFallbackAttemptKey === attemptKey) return false;
    ws._historyFallbackAttemptKey = attemptKey;
    ws._historyFallbackInFlight = true;
    if (!markHistoryLoading(id, 'history-http-fallback:' + String(reason || 'unavailable'))) {
      ws._historyFallbackInFlight = false;
      return false;
    }
    var controller = ensureHistoryOperationController(id, ws);
    var originating = controller.operation(Number(originatingRequestId || 0));
    var fallbackPayload = {
      mode: originating ? originating.mode : 'replace',
      historyLane: originating ? originating.lane : 'history',
      projectionEpoch: originating && originating.requestedGeneration,
      orderingEpoch: originating && originating.requestedOrderingGeneration,
      newHistoryCycle: false,
    };
    if (originating && originating.cursor) {
      if (originating.mode === 'prepend') fallbackPayload.before = originating.cursor;
      else if (originating.mode === 'newer') fallbackPayload.afterCursor = originating.cursor;
      else if (originating.mode === 'append') fallbackPayload.historyWatermark = originating.cursor;
      else if (originating.mode === 'around') fallbackPayload.around = originating.cursor;
    }
    var fallbackOperation = registerHistoryTransportOperation(id, ws, fallbackPayload, 'http');
    var fallbackRequestId = fallbackOperation.requestId;
    // The captured operation owner, in canonical decimal text, is the
    // ONLY identity this request may carry. An operation with no known owner appends nothing --
    // never literal "undefined"/"null" text and never another operation's identity.
    var fallbackOwnerInstanceId = fallbackOperation.controllerInstanceId;
    var fallbackOwnerKnown = typeof fallbackOwnerInstanceId === 'number'
      && Number.isSafeInteger(fallbackOwnerInstanceId)
      && fallbackOwnerInstanceId > 0;
    function ownsFallbackScope() {
      return ownsHistorySessionOwner(id, ws, controller)
        && ws._historyFallbackAttemptKey === attemptKey;
    }
    function ownsPendingFallback() {
      if (!ownsFallbackScope()) return false;
      var operation = controller.operation(fallbackRequestId);
      return !!operation && operation.status === 'pending';
    }
    try {
      var query = '/api/session/messages?id=' + encodeURIComponent(id)
        + '&limit=' + MEMDA_HISTORY_PAGE + '&compact=conversation'
        + '&historyRequestId=' + fallbackOperation.requestId
        + '&historyContractVersion=' + fallbackOperation.contractVersion
        + '&historyCycleId=' + fallbackOperation.cycleId
        + '&historyMode=' + encodeURIComponent(fallbackOperation.mode)
        + '&historyCursor=' + encodeURIComponent(fallbackOperation.cursor || '')
        + '&requestedGeneration=' + Number(fallbackOperation.requestedGeneration || 0)
        + '&requestedOrderingGeneration='
        + Number(fallbackOperation.requestedOrderingGeneration || 0);
      if (fallbackOwnerKnown) {
        query += '&historyControllerInstanceId=' + String(fallbackOwnerInstanceId);
      }
      if (fallbackPayload.before) query += '&before=' + encodeURIComponent(fallbackPayload.before);
      if (fallbackPayload.afterCursor) query += '&afterCursor=' + encodeURIComponent(fallbackPayload.afterCursor);
      if (fallbackPayload.around) query += '&around=' + encodeURIComponent(fallbackPayload.around);
      // bulk history read -- queue through CTMNet (js/net-scheduler.js) with the deadline armed at dispatch; with no CTMNet global this is the plain fetch it always was.
      var _historyNet = (typeof window !== 'undefined' && window.CTMNet) || (typeof globalThis !== 'undefined' && globalThis.CTMNet) || null, response = (_historyNet && typeof _historyNet.bulk === 'function') ? await _historyNet.bulk(query, { cache: 'no-store' }, { timeoutMs: MEMDA_HISTORY_REQUEST_TIMEOUT_MS }) : await fetch(query, { cache: 'no-store' });
      if (!ownsPendingFallback()) return false;
      // The refusal happens BEFORE any response consumption: a response that
      // echoes a FOREIGN/malformed incarnation is ignored outright -- before response.ok, before
      // the body is read, before the transient envelope, before every failure/reset/settlement
      // path, so the operation and its genuine deadline stay pending and nothing is rendered,
      // counted or recovered. The fence is PRESENCE-conditional: null/undefined (the real
      // Headers contract and the legacy fakes) is ABSENCE, not a refusal -- a headerless
      // response keeps its exact legacy content compatibility, INCLUDING for an old/unqualified
      // dispatch snapshot with no known owner. A PRESENT header can never be qualified by an
      // unknown owner (and never by a diagnostic fallback): it must equal the captured owner's
      // canonical text exactly. A header read that THROWS is deliberately NOT swallowed here --
      // it is an owned HTTP observation failure the existing outer catch accounts for (body
      // never read, one failure increment), never a silent downgrade to headerless success.
      // Same-realm correlation only: not cryptographic auth and not server-store history proof.
      var responseHeaders = response && response.headers
        && typeof response.headers.get === 'function' ? response.headers : null;
      var rawControllerEcho = responseHeaders
        ? responseHeaders.get('X-CTM-History-Controller-Instance-Id') : null;
      var echoedControllerInstanceId = rawControllerEcho === undefined ? null : rawControllerEcho;
      if (echoedControllerInstanceId !== null
          && (!fallbackOwnerKnown
            || echoedControllerInstanceId !== String(fallbackOwnerInstanceId))) {
        return false;
      }
      if (!response.ok) throw new Error('history_http_' + response.status);
      var body = await response.json();
      if (!ownsPendingFallback()) return false;
      if (!body || !Array.isArray(body.messages)) throw new Error('history_http_invalid_response');
      // a degraded/pending envelope (`result.transient === true`, always zero messages) is a
      // 200 response but NOT real history. Treat it like a failed fallback attempt so the
      // existing retry/fallback accounting (failure count, markHistoryUnavailable, auto-
      // retry) applies instead of silently latching an empty conversation.
      var bodyTransient = !!(body.result && body.result.transient === true)
        || (String(body.result && body.result.status || '') === 'degraded' && body.messages.length === 0);
      if (bodyTransient) {
        var transientError = new Error('history_http_transient');
        transientError.memdaHistoryReason = String(body.result && body.result.reason || reason || 'meta_unavailable');
        throw transientError;
      }
      // The response header object was already captured and fenced above; reuse it for the
      // existing v3/request-id/cursor/generation echo instead of re-reading the response here.
      var echoedVersion = responseHeaders
        ? Number(responseHeaders.get('X-CTM-History-Contract-Version') || 0) : 0;
      var hasV3Echo = echoedVersion >= HistoryRequestRegistry.HISTORY_CONTRACT_VERSION;
      if (hasV3Echo
          && Number(responseHeaders.get('X-CTM-History-Request-Id') || 0) !== fallbackRequestId) {
        throw new Error('history_http_request_id_mismatch');
      }
      var echoedCursor = hasV3Echo
        ? decodeURIComponent(responseHeaders.get('X-CTM-History-Cursor') || '') : undefined;
      if (echoedCursor === '') echoedCursor = null;
      if (!ownsPendingFallback()) return false;
      ws._historyFallbackFailures = 0;
      var message = {
        type: 'memda-history',
        id: id,
        historyRequestId: fallbackRequestId,
        historyContractVersion: echoedVersion,
        historyCycleId: hasV3Echo
          ? Number(responseHeaders.get('X-CTM-History-Cycle-Id') || 0) : undefined,
        historyMode: hasV3Echo
          ? responseHeaders.get('X-CTM-History-Mode') : undefined,
        requestedCursor: hasV3Echo ? echoedCursor : undefined,
        requestedGeneration: hasV3Echo
          ? Number(responseHeaders.get('X-CTM-History-Requested-Generation') || 0)
          : undefined,
        requestedOrderingGeneration: hasV3Echo
          ? Number(responseHeaders.get('X-CTM-History-Requested-Ordering-Generation') || 0)
          : undefined,
        mode: fallbackOperation.mode,
        messages: body.messages,
        total: Number.isFinite(Number(body.total)) ? Number(body.total) : body.messages.length,
        hasMore: body.has_more === true || body.hasMore === true,
        olderCursor: body.olderCursor || body.older_cursor || null,
        newerCursor: body.newerCursor || body.newer_cursor || null,
        coverage: body.coverage,
        timeline: body.timeline,
        timelineIdentity: body.timelineIdentity,
        result: body.result,
        source: 'http-fallback',
        // the HTTP fallback serves a DIFFERENT store (`/api/session/messages`,
        // compact=conversation) that does not necessarily echo importProgress even when
        // the WS-driven store's last known state was mid-import. handleHistory
        // unconditionally sets lifecycle.importProgress to null when the message lacks
        // the field — forward the last known non-null value here so an in-progress
        // import banner does not flicker to "unknown" just because this reply took the
        // fallback path.
        importProgress: (body.importProgress && typeof body.importProgress === 'object')
          ? body.importProgress
          : (ensureHistoryLifecycle(id, ws).importProgress || null),
      };
      // A matching PRESENT echo adds the NUMERIC owned incarnation to
      // the synthetic reply (never the raw header text) so the ordinary admission path can
      // correlate it. A missing echo adds NO own property -- not undefined -- which is exactly
      // the old headerless-server content path.
      if (echoedControllerInstanceId !== null) {
        message.historyControllerInstanceId = fallbackOwnerInstanceId;
      }
      if (body.projection && typeof body.projection === 'object' && !Array.isArray(body.projection)) {
        message.projection = body.projection;
      }
      if (body.resume && typeof body.resume === 'object' && !Array.isArray(body.resume)) {
        message.resume = body.resume;
      }
      if (typeof body.expiredReason === 'string' && body.expiredReason.length > 0) message.expiredReason = body.expiredReason;
      if (typeof body.error === 'string' && body.error.length > 0) message.error = body.error;
      if (body.cursorStale === true) message.cursorStale = true;
      if (body.watermarkStale === true) message.watermarkStale = true;
      if (body.epochAdvanced === true) message.epochAdvanced = true;
      // The local transport here is HTTP, so the served view is conversation-v2: copy only the
      // carrier's typed namespace metadata onto the synthetic reply. This sits after every
      // existing body copy above and BEFORE the unchanged final owner guard below, so a retired
      // owner still returns without reading the late body at all, and no body field is
      // spread/copied wholesale.
      Object.assign(message, historyObservationFields(body, 'conversation-v2'));
      if (!ownsPendingFallback()) return false;
      handleHistory(message, 'http');
      return true;
    } catch (error) {
      if (!ownsPendingFallback()) return false;
      ws._historyFallbackFailures = Number(ws._historyFallbackFailures || 0) + 1;
      console.warn('[memda-history] HTTP fallback failed:', error && error.message ? error.message : error);
      markHistoryUnavailable(
        id,
        ws,
        fallbackRequestId,
        fallbackOperation.mode,
        (error && error.memdaHistoryReason) || reason || 'meta_unavailable'
      );
      return false;
    } finally {
      if (ownsFallbackScope()) ws._historyFallbackInFlight = false;
    }
  }

  function markHistoryRequestTimedOut(id, ws, request) {
    request = request || {};
    var requestId = Number(request.requestId || 0);
    if (request.latch === 'reproject'
        && requestId
        && requestId !== Number(ws._historyReprojectRequestId || 0)) return;
    var reason = request.sendDropped ? 'meta_unavailable' : 'pool_timeout';
    if (request.latch === 'reproject') {
      var repairRegistry = ws._historyRepairRegistry;
      if (!repairRegistry || !HistoryRequestRegistry.completeRepairOperation(
        repairRegistry, requestId, 'timed_out', reason, Date.now()
      )) return;
      ws._historyReprojectPending = false;
      ws._historyDegraded = true;
      setHistoryRepairState(ws, 'failed', '');
      ws.historyIntegrityError = request.sendDropped
        ? 'History repair request could not be sent while disconnected.'
        : 'History repair request timed out.';
      renderSession(id);
      return;
    }
    var mode = String(request.mode || 'replace');
    var controller = ensureHistoryOperationController(id, ws);
    var transition = request.sendDropped
      ? controller.fail(requestId, reason)
      : controller.timeout(requestId);
    if (!transition.changed) return;
    handleOwnedHistoryTimeout(id, transition.operation, request.sendDropped === true);
  }

  function handleOwnedHistoryTimeout(id, operation, sendDropped) {
    var ws = getState(id);
    if (!ws || !operation) return;
    var reason = sendDropped ? 'meta_unavailable' : 'pool_timeout';
    var history = ensureHistoryLifecycle(id, ws);
    history.lastError = { code: reason, recoverable: true };
    history.freshness = { state: 'stale', observedAt: Date.now() };
    presentHistoryUnavailable(
      id,
      ws,
      reason,
      sendDropped
        ? 'History request could not be sent while disconnected.'
        : 'History request timed out',
      operation.mode
    );
    recordHistoryProtocolEvent(id, ws, sendDropped
      ? 'history_request_send_dropped' : 'history_request_timed_out', {
      requestId: operation.requestId,
      cycleId: operation.cycleId,
      lane: operation.lane,
      mode: operation.mode,
      transport: operation.transport,
      contractVersion: operation.contractVersion,
      reason: reason,
      durationMs: operation.startedAt ? Math.max(0, Date.now() - operation.startedAt) : 0,
    });
    if (operation.lane === 'history') ws._historyCursorRecoveryPending = false;
    if (operation.transport === 'websocket') {
      void fetchHistoryFallbackHttp(id, reason, operation.requestId);
    }
  }

  function historyRequestLaneForPayload(payload) {
    if (payload.historyLane) return String(payload.historyLane);
    if (payload.mode === 'prepend') return 'older';
    if (payload.mode === 'newer') return 'newer';
    if (payload.mode === 'append' && payload.reason === 'memda-history-watermark-continue') {
      return 'newer';
    }
    return 'history';
  }

  function registerHistoryTransportOperation(id, ws, payload, transport) {
    var history = ensureHistoryLifecycle(id, ws);
    var mode = String(payload.mode || 'replace');
    var lane = historyRequestLaneForPayload(payload);
    var dispatch = ensureHistoryOperationController(id, ws).dispatch({
      mode: mode,
      lane: lane,
      transport: transport || 'websocket',
      timelineIdentity: history.key && history.key.timelineIdentity,
      cursor: payload.before || payload.afterCursor || payload.historyWatermark || payload.around || null,
      requestedGeneration: Math.max(0, Number(payload.projectionEpoch || ws._historyProjectionEpoch) || 0),
      requestedOrderingGeneration: Math.max(0, Number(payload.orderingEpoch || ws._historyOrderingEpoch) || 0),
      newCycle: Object.prototype.hasOwnProperty.call(payload, 'newHistoryCycle')
        ? payload.newHistoryCycle === true
        : (mode === 'replace' || mode === 'around'),
      timeoutMs: MEMDA_HISTORY_REQUEST_TIMEOUT_MS,
    });
    var operation = dispatch.operation;
    ws.historyRequestSeq = operation.requestId;
    ws.historyRequestId = operation.requestId;
    payload.historyRequestId = operation.requestId;
    payload.historyContractVersion = operation.contractVersion;
    payload.historyCycleId = operation.cycleId;
    payload.historyMode = operation.mode;
    payload.historyCursor = operation.cursor;
    payload.requestedGeneration = operation.requestedGeneration;
    payload.requestedOrderingGeneration = operation.requestedOrderingGeneration;
    // Controller incarnation: the OUTBOUND value comes ONLY from the operation the controller
    // itself dispatched (captured immutably, by value) -- never from the caller's payload hint,
    // never from a diagnostic fallback and never from a fresh allocation. A caller lookalike is
    // overwritten with the owned value; an operation with no known owner omits the field
    // entirely rather than serializing undefined/null/an unowned caller hint (the intended
    // unfenced compatibility for old internal callers, not a fallback identity).
    var ownedControllerInstanceId = operation.controllerInstanceId;
    if (typeof ownedControllerInstanceId === 'number'
        && Number.isSafeInteger(ownedControllerInstanceId)
        && ownedControllerInstanceId > 0) {
      payload.historyControllerInstanceId = ownedControllerInstanceId;
    } else {
      delete payload.historyControllerInstanceId;
    }
    dispatch.superseded.forEach(function(previous) {
      recordHistoryProtocolEvent(id, ws, 'history_request_superseded', {
        requestId: previous.requestId,
        previousRequestId: previous.requestId,
        nextRequestId: operation.requestId,
        cycleId: previous.cycleId,
        lane: previous.lane,
        mode: previous.mode,
        transport: previous.transport,
        contractVersion: previous.contractVersion,
        reason: previous.terminalReason || 'superseded',
      });
    });
    recordHistoryProtocolEvent(id, ws, 'history_request_started', {
      requestId: operation.requestId,
      cycleId: operation.cycleId,
      lane: operation.lane,
      mode: operation.mode,
      transport: operation.transport,
      contractVersion: operation.contractVersion,
    });
    return operation;
  }

  function sendHistoryRequest(id, key, payload) {
    var ws = getState(id);
    if (!ws) return false;
    if (!Object.prototype.hasOwnProperty.call(payload, 'projectionEpoch')) {
      payload.projectionEpoch = Math.max(0, Number(ws._historyProjectionEpoch) || 0);
    }
    if (!Object.prototype.hasOwnProperty.call(payload, 'orderingEpoch')) {
      payload.orderingEpoch = Math.max(0, Number(ws._historyOrderingEpoch) || 0);
    }
    var operation = registerHistoryTransportOperation(id, ws, payload, 'websocket');
    if (operation.lane === 'history') {
      markHistoryLoading(id, payload.reason || 'memda-history-request');
    }
    payload.deadlineMs = MEMDA_HISTORY_REQUEST_TIMEOUT_MS;
    if (send(payload) !== false) return true;
    var failed = ensureHistoryOperationController(id, ws).fail(
      operation.requestId, 'send_dropped'
    );
    if (failed.changed) handleOwnedHistoryTimeout(id, failed.operation, true);
    return false;
  }

  function requestHistory(id, reason, opts) {
    opts = opts || {};
    if (!shouldRequestHistory(id, opts)) return false;
    var s = state.sessions.get(id);
    var ws = getState(id);
    if (!s || !ws) return false;
    s.needsAttach = false;
    var offset = Math.max(0, Number(opts.offset) || 0);
    var historyWatermark = '';
    var projectionEpoch = Math.max(0, Number(ws._historyProjectionEpoch) || 0);
    if (!opts.around && opts.watermark !== false && offset === 0 && opts.noCache !== true && projectionEpoch > 0) {
      historyWatermark = durableHistoryWatermark(ws);
    }
    var payload = {
      type: 'memda-history-request',
      id: id,
      reason: reason || 'memda-history-request',
      historyRequestId: ws.historyRequestId,
      // Rehydrate a page from the newest end. offset 0 is the newest page; prompt navigation may
      // request a deeper replace page around a durable prompt, while scroll-up uses prepend.
      limit: opts.limit || MEMDA_HISTORY_PAGE,
      offset: offset,
      mode: opts.around ? 'around' : (historyWatermark ? 'append' : 'replace'),
    };
    // only carry noCache when actually asked to skip the fresh
    // row-store lane (auto-retry/visibility-retry stopped passing this).
    if (opts.noCache === true) payload.noCache = true;
    if (historyWatermark) {
      payload.historyWatermark = historyWatermark;
      payload.projectionEpoch = projectionEpoch;
    }
    if (opts.around) payload.around = String(opts.around);
    return sendHistoryRequest(id, ws.historyRequestId + ':' + payload.mode, payload);
  }

  // Lazy-load the next OLDER page (scroll-up). Bypasses shouldRequestHistory/markHistoryLoading so it
  // does NOT flip the session back to the 'loading' spinner — it's an additive prepend. Reuses the
  // current historyRequestId so a fresh full rehydrate (which bumps the id) supersedes a stale older
  // page. Guarded against re-entrancy; deliberately NOT gated on isGenerating — Memda turns can run
  // for hours and handleHistory's prepend branch filters live-turn rows, so a user scrolling up
  // mid-turn must still get older pages.
  function requestOlderHistory(id) {
    var ws = getState(id);
    var s = state.sessions.get(id);
    if (!ws || !s) return false;
    if (ensureHistoryOperationController(id, ws).isLanePending('older') || !ws._histHasOlder) return false;
    if (ws._suppressOlderHistoryScroll) return false;
    var payload = {
      type: 'memda-history-request',
      id: id,
      reason: 'memda-history-older',
      historyRequestId: ws.historyRequestId,
      limit: MEMDA_HISTORY_PAGE,
      mode: 'prepend',
      noCache: false,
    };
    if (ws._histOlderCursor) payload.before = ws._histOlderCursor;
    else payload.offset = Number(ws._histOldestOffset) || 0; // one-release bootstrap compatibility
    refreshHistoryPresentation(id);
    return sendHistoryRequest(id, ws.historyRequestId + ':prepend', payload);
  }

  // Continue a valid forward-watermark catch-up without switching to a
  // destructive newest-page replace. The last appended durable row is the
  // next fence; this path never re-enters the visible loading state.
  function requestNewerHistory(id, ws) {
    if (!ws || ensureHistoryOperationController(id, ws).isLanePending('newer')) return false;
    if (ws._histHasNewer && ws._histNewerCursor) {
      refreshHistoryPresentation(id);
      return sendHistoryRequest(id, ws.historyRequestId + ':newer', {
        type: 'memda-history-request',
        id: id,
        reason: 'memda-history-newer',
        historyRequestId: ws.historyRequestId,
        limit: MEMDA_HISTORY_PAGE,
        mode: 'newer',
        afterCursor: ws._histNewerCursor,
        noCache: false,
      });
    }
    var historyWatermark = durableHistoryWatermark(ws);
    var projectionEpoch = Math.max(0, Number(ws._historyProjectionEpoch) || 0);
    if (!historyWatermark || !projectionEpoch) return false;
    refreshHistoryPresentation(id);
    return sendHistoryRequest(id, ws.historyRequestId + ':append', {
      type: 'memda-history-request',
      id: id,
      reason: 'memda-history-watermark-continue',
      historyRequestId: ws.historyRequestId,
      limit: MEMDA_HISTORY_PAGE,
      mode: 'append',
      historyWatermark: historyWatermark,
      projectionEpoch: projectionEpoch,
      noCache: false,
    });
  }

  function requestHistoryGapRepair(id, history) {
    var repair = historyGapRepairRequest(history);
    if (!repair) return requestHistory(id, 'history-gap-repair', { force: true, noCache: true });
    var ws = getState(id);
    if (!ws) return false;
    if (repair.mode === 'prepend') {
      if (ensureHistoryOperationController(id, ws).isLanePending('older')) return false;
      refreshHistoryPresentation(id);
      return sendHistoryRequest(id, ws.historyRequestId + ':gap-prepend', {
        type: 'memda-history-request',
        id: id,
        reason: 'history-gap-repair',
        historyRequestId: ws.historyRequestId,
        limit: MEMDA_HISTORY_PAGE,
        mode: 'prepend',
        before: repair.before,
        noCache: true,
      });
    }
    if (repair.mode === 'newer') {
      if (ensureHistoryOperationController(id, ws).isLanePending('newer')) return false;
      refreshHistoryPresentation(id);
      return sendHistoryRequest(id, ws.historyRequestId + ':gap-newer', {
        type: 'memda-history-request',
        id: id,
        reason: 'history-gap-repair',
        historyRequestId: ws.historyRequestId,
        limit: MEMDA_HISTORY_PAGE,
        mode: 'newer',
        afterCursor: repair.afterCursor,
        noCache: true,
      });
    }
    return requestHistory(id, 'history-gap-repair', {
      force: true,
      noCache: true,
      around: repair.around,
    });
  }

  // The newest durable page can be shorter than the message viewport. In that
  // state the bottom-aligning flex spacer leaves no scroll range, so the user
  // cannot produce the scroll event that normally requests the next page.
  // Hydrate one older page after rendering; each prepend repeats this check
  // until the viewport is filled or the server reports that history is complete.
  function fillMemdaHistoryViewport(id, ws, messagesArea) {
    if (!ws || !messagesArea || !ws._histHasOlder
        || ensureHistoryOperationController(id, ws).isLanePending('older') || ws.isGenerating) return;
    if (!messagesArea.isConnected || !isMemdaSessionVisible(id)) return;
    if (ws._suppressOlderHistoryScroll) return;
    var scrollRange = Math.max(0, messagesArea.scrollHeight - messagesArea.clientHeight);
    if (scrollRange <= 1) requestOlderHistory(id);
  }
  function markHistoryLoaded(id) {
    var s = state.sessions.get(id);
    var ws = getState(id);
    if (!s || !ws) return false;
    ws.historyStatus = 'loaded';
    ws.historyError = '';
    ws.historyLoadedAt = Date.now();
    ws.historyLoadReason = '';
    s._memdaHistoryRequested = true;
    s._memdaHistoryLoading = false;
    s._memdaHistoryLoaded = true;
    s._memdaHistoryLoadedAt = ws.historyLoadedAt;
    return true;
  }
  function _renderEmptyStateChipsIfNeeded(id, messagesArea) {
    if (!messagesArea) return;
    var ws = getState(id);
    if (!ws) return;
    var presentation = historyPresentationForSession(id, ws);
    ws.historyConfirmedEmpty = presentation.mode === 'empty';
    // Known content remains visible while refresh, pagination, or repair runs.
    if (_hasRenderableMessages(ws)) {
      _removeEmptyAndLoadingState(messagesArea);
      _renderHistoryContentStatus(id, ws, messagesArea, presentation);
      return;
    }
    _removeHistoryContentStatus(messagesArea, ws);
    if (presentation.mode === 'loading') {
      _removeEmptyStateChips(messagesArea);
      _removeHistoryErrorState(messagesArea);
      if (window.CTM_MEMDA_HISTORY_LIFECYCLE_PRESENTATION === false) {
        _renderLegacyHistoryLoadingState(messagesArea);
      } else {
        // First paint stays stable. We do not yet have latency evidence for a
        // delayed indicator threshold, and an in-flight tail request is not
        // user meaningful progress by itself.
        _removeHistoryLoadingState(messagesArea);
      }
      return;
    }
    _removeHistoryLoadingState(messagesArea);
    if (presentation.mode === 'error' || presentation.mode === 'gap') {
      _removeEmptyStateChips(messagesArea);
      _renderHistoryErrorState(id, ws, messagesArea);
      return;
    }
    _removeHistoryErrorState(messagesArea);
    if (presentation.mode !== 'empty') return;
    if (messagesArea.querySelector('.memda-empty-state')) return;
    var wrap = document.createElement('div');
    wrap.className = 'memda-empty-state';
    var headline = document.createElement('div');
    headline.className = 'memda-empty-headline';
    headline.textContent = 'Try one of these to get started';
    wrap.appendChild(headline);
    var chips = document.createElement('div');
    chips.className = 'memda-empty-chips';
    EMPTY_STATE_PROMPTS.forEach(function(p) {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'memda-empty-chip';
      chip.textContent = p.label;
      chip.title = p.prompt;
      chip.onclick = function() {
        var sess = document.getElementById('memda-session-' + id);
        var input = sess ? sess.querySelector('.memda-input') : null;
        if (input) {
          input.value = p.prompt;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.focus();
        }
      };
      chips.appendChild(chip);
    });
    wrap.appendChild(chips);
    messagesArea.appendChild(wrap);
  }
  function _renderLegacyHistoryLoadingState(messagesArea) {
    if (!messagesArea || messagesArea.querySelector('.memda-history-loading-state')) return;
    var wrap = document.createElement('div');
    wrap.className = 'memda-history-loading-state';
    wrap.setAttribute('role', 'status');
    wrap.setAttribute('aria-live', 'polite');
    var badge = document.createElement('div');
    badge.className = 'memda-history-loading-badge';
    var spinner = document.createElement('span');
    spinner.className = 'memda-history-loading-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    badge.appendChild(spinner);
    var badgeText = document.createElement('span');
    badgeText.textContent = 'Loading';
    badge.appendChild(badgeText);
    wrap.appendChild(badge);
    var title = document.createElement('div');
    title.className = 'memda-history-loading-title';
    title.textContent = 'Rehydrating Memda session history';
    wrap.appendChild(title);
    var copy = document.createElement('div');
    copy.className = 'memda-history-loading-copy';
    copy.textContent = 'Messages are being replayed after restart. You can keep typing while CTM catches up.';
    wrap.appendChild(copy);
    messagesArea.appendChild(wrap);
  }
  // "History import incomplete — N of M MB imported" — reuses the same MB
  // formatting the rest of the app uses for source-size copy (one decimal, floor at 0).
  function _formatImportProgressText(importProgress) {
    var ingestedMb = Math.max(0, Number(importProgress.ingestedBytes || 0)) / (1024 * 1024);
    var totalMb = Math.max(0, Number(importProgress.totalBytes || 0)) / (1024 * 1024);
    return 'History import incomplete — ' + ingestedMb.toFixed(1) + ' of ' + totalMb.toFixed(1) + ' MB imported.';
  }
  function _renderHistoryContentStatus(id, ws, messagesArea, presentation) {
    if (!messagesArea) return;
    var history = ensureHistoryLifecycle(id, ws);
    var text = '';
    var hasGap = history.coverage && history.coverage.level === 'gapped';
    var importProgress = history.importProgress;
    var hasImportGap = !!(importProgress && importProgress.state && importProgress.state !== 'active');
    var catchUp = history.catchUp || {};
    var catchUpLagSeconds = Math.max(0, Math.round(Number(catchUp.lagSeconds || 0)));
    // a lag-only catch-up page renders as a quiet strip with no button, and
    // escalates to a "Retry" button only once stall check has flipped `stalled`.
    var isCatchUpStalled = !hasGap && !hasImportGap && catchUp.stalled === true;
    var isCatchingUp = !isCatchUpStalled && !hasGap && !hasImportGap && catchUp.active === true;
    if (presentation && presentation.loadingEarlier) text = 'Loading earlier messages...';
    else if (hasGap) text = 'Some messages are unavailable.';
    else if (hasImportGap) text = _formatImportProgressText(importProgress);
    else if (isCatchUpStalled) {
      text = catchUpLagSeconds >= 1
        ? 'History is delayed (' + catchUpLagSeconds + 's behind)'
        : 'History is delayed';
    }
    else if (isCatchingUp) {
      text = catchUpLagSeconds >= 1
        ? 'Syncing — ' + catchUpLagSeconds + 's behind'
        : 'Checking for newer messages...';
    } else if (presentation && presentation.pending) text = 'Checking for newer messages...';
    else if (presentation && presentation.stale) text = 'Conversation history may be incomplete.';
    if (!text) {
      _removeHistoryContentStatus(messagesArea, ws);
      return;
    }
    var pending = !!(presentation && presentation.pending);
    var gapRepair = hasGap ? historyGapRepairRequest(history) : null;
    var signature = [text, pending ? 'pending' : 'settled', gapRepair ? JSON.stringify(gapRepair) : ''].join('|');
    var status = messagesArea.querySelector('.memda-history-content-status');
    if (status && status.dataset.historySignature === signature) return;
    if (!status) {
      status = document.createElement('div');
      status.className = 'memda-history-content-status';
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      messagesArea.insertBefore(status, messagesArea.firstChild);
    } else {
      while (status.firstChild) status.removeChild(status.firstChild);
    }
    status.dataset.historySignature = signature;
    if (pending) {
      if (!ws._historyLifecycleIndicator || !ws._historyLifecycleIndicator.shownAt) {
        ws._historyLifecycleIndicator = {
          requestId: Number(ws.historyRequestId || 0),
          shown: true,
          shownAt: Date.now(),
          visibleMs: 0,
        };
      }
      var spinner = document.createElement('span');
      spinner.className = 'memda-history-loading-spinner';
      spinner.setAttribute('aria-hidden', 'true');
      status.appendChild(spinner);
    } else if (ws._historyLifecycleIndicator && ws._historyLifecycleIndicator.shownAt) {
      ws._historyLifecycleIndicator.visibleMs += Math.max(
        0,
        Date.now() - Number(ws._historyLifecycleIndicator.shownAt)
      );
      ws._historyLifecycleIndicator.shownAt = 0;
    }
    var label = document.createElement('span');
    label.textContent = text;
    status.appendChild(label);
    if (isCatchUpStalled) {
      var stallRetry = document.createElement('button');
      stallRetry.type = 'button';
      stallRetry.className = 'memda-msg-action';
      stallRetry.textContent = 'Retry';
      stallRetry.setAttribute('aria-label', 'Retry Memda history refresh');
      stallRetry.addEventListener('click', function() {
        requestHistory(id, 'history-catchup-stalled', { force: true });
      });
      status.appendChild(stallRetry);
    } else if (isCatchingUp) {
      // No button while quietly syncing, even with a stale
      // history.lastError left over from an unrelated earlier failure.
    } else if ((history.lastError || hasGap) && !presentation.pending) {
      var retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'memda-msg-action';
      retry.textContent = gapRepair ? 'Retry missing range' : (hasGap ? 'Retry history' : 'Retry');
      retry.addEventListener('click', function() {
        if (hasGap) requestHistoryGapRepair(id, history);
        else requestHistory(id, 'history-content-retry', { force: true, noCache: true });
      });
      status.appendChild(retry);
    }
  }

  function renderRecentActivityBoundary(id, ws, messagesArea) {
    if (!ws || !messagesArea || !messagesArea.querySelector) return;
    var existing = messagesArea.querySelector('.memda-history-recent-boundary');
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    var history = ensureHistoryLifecycle(id, ws);
    var rangePresentation = historyRangePresentation(ws._histLoadedRanges);
    var importProgress = history && history.importProgress;
    var importIncomplete = !!(importProgress && importProgress.state
      && importProgress.state !== 'active');
    if (!rangePresentation.hasGap && !importIncomplete) return;

    var boundary = document.createElement('div');
    boundary.className = 'memda-history-recent-boundary';
    boundary.setAttribute('role', 'separator');
    boundary.setAttribute('aria-label', rangePresentation.recentLabel);
    var label = document.createElement('span');
    label.textContent = rangePresentation.recentLabel;
    boundary.appendChild(label);

    var target = null;
    var recentStart = Number(rangePresentation.recentRange && rangePresentation.recentRange[0]);
    var indexed = messagesArea.querySelectorAll('[data-memda-history-index]');
    for (var i = 0; i < indexed.length; i++) {
      if (!Number.isFinite(recentStart)
          || Number(indexed[i].dataset.memdaHistoryIndex) >= recentStart) {
        target = typeof indexed[i].closest === 'function'
          ? (indexed[i].closest('.memda-turn') || indexed[i])
          : indexed[i];
        break;
      }
    }
    if (!target) target = messagesArea.querySelector('.memda-turn');
    if (target && target.parentNode === messagesArea) messagesArea.insertBefore(boundary, target);
    else messagesArea.appendChild(boundary);
  }

  function _removeHistoryContentStatus(messagesArea, ws) {
    if (!messagesArea) return;
    if (!ws && messagesArea.id && messagesArea.id.indexOf('memda-messages-') === 0) {
      ws = getState(messagesArea.id.slice('memda-messages-'.length));
    }
    var ex = messagesArea.querySelector('.memda-history-content-status');
    if (ex && ws && ws._historyLifecycleIndicator && ws._historyLifecycleIndicator.shownAt) {
      ws._historyLifecycleIndicator.visibleMs += Math.max(
        0,
        Date.now() - Number(ws._historyLifecycleIndicator.shownAt)
      );
      ws._historyLifecycleIndicator.shownAt = 0;
    }
    if (ex && ex.parentNode) ex.parentNode.removeChild(ex);
  }
  function _removeHistoryLoadingState(messagesArea) {
    if (!messagesArea) return;
    var ex = messagesArea.querySelector('.memda-history-loading-state');
    if (ex && ex.parentNode) ex.parentNode.removeChild(ex);
  }
  function _renderHistoryErrorState(id, ws, messagesArea) {
    if (!messagesArea || messagesArea.querySelector('.memda-history-error-state')) return;
    var wrap = document.createElement('div');
    wrap.className = 'memda-history-notice-state memda-history-error-state';
    wrap.setAttribute('role', 'alert');
    var history = ensureHistoryLifecycle(id, ws);
    var hasGap = history.coverage && history.coverage.level === 'gapped';
    var badge = document.createElement('div');
    badge.className = 'memda-history-loading-badge error';
    badge.textContent = hasGap ? 'History incomplete' : 'History unavailable';
    wrap.appendChild(badge);
    var title = document.createElement('div');
    title.className = 'memda-history-loading-title';
    title.textContent = hasGap ? 'Some messages are unavailable' : "Couldn't refresh this conversation";
    wrap.appendChild(title);
    var copy = document.createElement('div');
    copy.className = 'memda-history-loading-copy';
    copy.textContent = hasGap
      ? 'CTM detected a gap in the durable conversation range.'
      : (ws.historyError || 'The request did not complete. Your existing messages are unchanged.');
    wrap.appendChild(copy);
    var retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'memda-msg-action memda-history-error-retry';
    var gapRepair = hasGap ? historyGapRepairRequest(history) : null;
    retry.textContent = gapRepair ? 'Retry missing range' : (hasGap ? 'Retry history' : 'Retry');
    retry.addEventListener('click', function() {
      if (hasGap) requestHistoryGapRepair(id, history);
      else requestHistory(id, 'history-error-retry', { force: true, noCache: true });
    });
    wrap.appendChild(retry);
    messagesArea.appendChild(wrap);
  }
  function _removeHistoryErrorState(messagesArea) {
    if (!messagesArea) return;
    var ex = messagesArea.querySelector('.memda-history-error-state');
    if (ex && ex.parentNode) ex.parentNode.removeChild(ex);
  }
  function _removeEmptyStateChips(messagesArea) {
    if (!messagesArea) return;
    var ex = messagesArea.querySelector('.memda-empty-state');
    if (ex && ex.parentNode) ex.parentNode.removeChild(ex);
  }
  function _removeEmptyAndLoadingState(messagesArea) {
    _removeEmptyStateChips(messagesArea);
    _removeHistoryLoadingState(messagesArea);
    _removeHistoryErrorState(messagesArea);
  }

  function refreshHistoryPresentation(id) {
    var ws = getState(id);
    var messagesArea = document.getElementById('memda-messages-' + id);
    if (!ws || !messagesArea) return;
    messagesArea.dataset.memdaHistoryHasOlder = ws._histHasOlder === true ? 'true' : 'false';
    _renderEmptyStateChipsIfNeeded(id, messagesArea);
  }

  function tokenParam() {
    return state && state.token ? '&token=' + encodeURIComponent(state.token) : '';
  }

  function imageUrl(filename) {
    return '/api/images/file/' + encodeURIComponent(filename || '');
  }

  function absoluteUrl(url) {
    try {
      return new URL(url, window.location.origin).href;
    } catch (_) {
      return url || '';
    }
  }

  function sanitizeImageFilename(name, fallbackExt) {
    var raw = String(name || '').trim();
    var cleaned = raw.replace(/[^\w.\-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!cleaned) cleaned = 'memda-image';
    if (!/\.(png|jpe?g|gif|webp|svg)$/i.test(cleaned)) cleaned += fallbackExt || '.png';
    return cleaned.slice(0, 96);
  }

  function extensionForMime(type) {
    if (/jpe?g/i.test(type || '')) return '.jpg';
    if (/gif/i.test(type || '')) return '.gif';
    if (/webp/i.test(type || '')) return '.webp';
    if (/svg/i.test(type || '')) return '.svg';
    return '.png';
  }

  function stripAttachmentReferenceBlock(text) {
    return String(text || '')
      .replace(/\n\nAttached images:\n(?:- .*(?:\n|$))+/m, '')
      .replace(/\s*\[Image #\d+\]\s*/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function stripAttachmentReferenceList(text) {
    return String(text || '')
      .replace(/\n\nAttached images:\n(?:- .*(?:\n|$))+/m, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function inputHistoryAttachments(attachments) {
    return branchSafeAttachments(attachments).map(function(att, idx) {
      if (!att || typeof att !== 'object') return null;
      var out = cloneJsonSafe(att, {});
      var filename = out.filename || out.name || '';
      if (!out.type) out.type = 'image';
      if (!out.label) out.label = '[Image #' + (idx + 1) + ']';
      if (!out.filename && out.name) out.filename = out.name;
      if (!out.name && out.filename) out.name = out.filename;
      if (!out.url && filename) out.url = imageUrl(filename);
      if (!out.mediaType && out.mimeType) out.mediaType = out.mimeType;
      if (out.data) delete out.data;
      return (out.url || out.path || out.file_path || out.filename || out.name) ? out : null;
    }).filter(Boolean);
  }

  function normalizeInputHistoryEntry(item, attachments) {
    var rawText = '';
    var refs = [];
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      rawText = item.text != null ? item.text : (item.content != null ? item.content : '');
      refs = inputHistoryAttachments(item.attachments);
    } else {
      rawText = item;
      refs = inputHistoryAttachments(attachments);
    }
    var clean = refs.length ? stripAttachmentReferenceList(rawText) : stripAttachmentReferenceBlock(rawText);
    if (refs.length) clean = appendAttachmentReferences(clean, refs);
    return { text: clean, attachments: refs };
  }

  function inputHistoryEntryKey(entry) {
    var attachments = Array.isArray(entry && entry.attachments) ? entry.attachments : [];
    var refs = attachments.map(function(att) {
      return [
        att && (att.label || ''),
        att && (att.filename || att.name || ''),
        att && (att.path || att.file_path || ''),
        att && (att.url || '')
      ].join('|');
    }).join('\u0001');
    return String((entry && entry.text) || '') + '\u0002' + refs;
  }

  function serializeInputHistoryEntry(entry) {
    return entry && entry.attachments && entry.attachments.length
      ? { text: entry.text, attachments: entry.attachments }
      : (entry && entry.text) || '';
  }

  function applyInputHistoryEntry(id, ws, textarea, entry) {
    var normalized = normalizeInputHistoryEntry(entry);
    ws.inputAttachments = normalized.attachments || [];
    setTextareaValue(textarea, normalized.text || '');
    renderComposerAttachments(id);
    updateSendButton(id, !!ws.isGenerating);
  }

  function recordInputHistory(ws, text, attachments) {
    var entry = normalizeInputHistoryEntry(text, attachments);
    if (!ws || (!entry.text && !entry.attachments.length)) return;
    var key = inputHistoryEntryKey(entry);
    ws.inputHistory = (ws.inputHistory || []).filter(function(item) {
      return inputHistoryEntryKey(normalizeInputHistoryEntry(item)) !== key;
    });
    ws.inputHistory.unshift(serializeInputHistoryEntry(entry));
    if (ws.inputHistory.length > 50) ws.inputHistory.length = 50;
    ws.inputHistoryIdx = -1;
    ws.inputDraft = '';
  }

  function seedInputHistoryFromMessages(ws) {
    if (!ws || !Array.isArray(ws.messages)) return;
    var merged = [];
    var keys = {};
    var bareTextPos = {};
    var add = function(text, attachments) {
      var entry = normalizeInputHistoryEntry(text, attachments);
      if (!entry.text && !entry.attachments.length) return;
      var key = inputHistoryEntryKey(entry);
      if (keys[key]) return;
      var bareKey = '\u0003' + stripAttachmentReferenceBlock(entry.text);
      if (entry.attachments.length) {
        // A durable history row can arrive without its attachment refs (rows written before the
        // row-store carried them). Upgrade that attachment-less twin in place rather than pushing
        // a second entry below it, so Up-arrow recalls the prompt WITH its image chip.
        var pos = bareTextPos[bareKey];
        if (pos != null) {
          merged[pos] = serializeInputHistoryEntry(entry);
          delete bareTextPos[bareKey];
          keys[key] = true;
          return;
        }
      } else if (bareTextPos[bareKey] == null) {
        bareTextPos[bareKey] = merged.length;
      }
      keys[key] = true;
      merged.push(serializeInputHistoryEntry(entry));
    };
    for (var i = ws.messages.length - 1; i >= 0; i--) {
      if (ws.messages[i] && ws.messages[i].role === 'user' && (typeof isOwnerPrompt !== 'function' || isOwnerPrompt({ role: 'user', text: memdaMessageText(ws.messages[i]) }))) add(ws.messages[i].content || '', ws.messages[i].attachments); // the composer ↑ history offers the owner's own prompts, never a CTM/peer delivery stored as a user row
    }
    (ws.inputHistory || []).forEach(function(item) {
      var entry = normalizeInputHistoryEntry(item);
      add(entry.text, entry.attachments);
    });
    ws.inputHistory = merged.slice(0, 50);
    ws.inputHistoryIdx = -1;
    ws.inputDraft = '';
  }

  function canRecallHistory(textarea, key, browsingHistory) {
    if (!textarea) return false;
    var value = textarea.value || '';
    var start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : value.length;
    var end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : start;
    if (start !== end) return false;
    var atStart = start === 0;
    var atEnd = end === value.length;
    var singleLine = value.indexOf('\n') < 0;
    if (key === 'ArrowUp') return atStart || (atEnd && (singleLine || browsingHistory));
    if (key === 'ArrowDown') return atEnd;
    return false;
  }

  var _composerLayoutStates = new WeakMap();
  var _composerLayoutObserved = new WeakSet();
  var _composerLayoutFontRefs = new Set();
  var _composerLayoutFontHooked = false;

  // rows must be computed the same for any edit kind (append,
  // backspace, mid-string edit, CJK/emoji, tabs), so the reuse guard below can
  // drop the ASCII-append-only restriction when the measure cache is enabled.
  // Wide code points (CJK ideographs, Hangul, fullwidth forms, most emoji)
  // occupy ~2 Latin-character cells; tabs are treated as a fixed 4-cell stop.
  // This mirrors common terminal/editor East-Asian-Width heuristics — it is an
  // approximation used only to decide whether to skip a measure, never to set
  // a height directly (see HEIGHT PARITY note on resizeComposerTextarea).
  function _composerIsWideCodePoint(cp) {
    return (
      (cp >= 0x1100 && cp <= 0x115F) ||
      (cp >= 0x2E80 && cp <= 0xA4CF && cp !== 0x303F) ||
      (cp >= 0xAC00 && cp <= 0xD7A3) ||
      (cp >= 0xF900 && cp <= 0xFAFF) ||
      (cp >= 0xFE30 && cp <= 0xFE4F) ||
      (cp >= 0xFF00 && cp <= 0xFF60) ||
      (cp >= 0xFFE0 && cp <= 0xFFE6) ||
      (cp >= 0x1F300 && cp <= 0x1FAFF) ||
      (cp >= 0x20000 && cp <= 0x3FFFD)
    );
  }

  function _composerLineWidthUnits(line) {
    var units = 0;
    for (var i = 0; i < line.length; i++) {
      var code = line.charCodeAt(i);
      var cp = code;
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < line.length) {
        var low = line.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          cp = (code - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
          i++;
        }
      }
      if (cp === 9) units += 4;
      else if (_composerIsWideCodePoint(cp)) units += 2;
      else units += 1;
    }
    return units;
  }

  function _composerTextProjection(value, capacity) {
    if (!isFinite(capacity) || capacity < 1) return null;
    var lines = String(value || '').split('\n');
    var rows = 0;
    lines.forEach(function(line) {
      rows += Math.max(1, Math.ceil(_composerLineWidthUnits(line) / capacity));
    });
    return { newlineCount: lines.length - 1, rows: rows };
  }

  function _composerMeasureCacheEnabled() {
    return typeof window === 'undefined' || window.CTM_COMPOSER_MEASURE_CACHE !== false;
  }

  var _composerMeasureCanvas = null;
  var _composerMeasureCtx = null;

  // Measured once per font/width epoch (called only from the `!metrics.cssBounds`
  // cold path in resizeComposerTextarea, never per keystroke). Falls back to the
  // fontSize approximation when canvas 2D text metrics are unavailable
  // (older browsers, or the composer-keystroke-hygiene test harness's minimal
  // document stub) -- the fallback only affects how many keystrokes get skipped,
  // never the height that eventually gets applied.
  function _composerMeasureCharWidthPx(computed, fallback) {
    try {
      if (!_composerMeasureCtx) {
        if (typeof document === 'undefined' || !document.createElement) return fallback;
        _composerMeasureCanvas = document.createElement('canvas');
        _composerMeasureCtx = _composerMeasureCanvas && _composerMeasureCanvas.getContext
          ? _composerMeasureCanvas.getContext('2d')
          : null;
        if (!_composerMeasureCtx) return fallback;
      }
      var fontStyle = (computed && computed.fontStyle) || 'normal';
      var fontWeight = (computed && computed.fontWeight) || 'normal';
      var fontSizePx = (computed && computed.fontSize) || (fallback + 'px');
      var fontFamily = (computed && computed.fontFamily) || 'sans-serif';
      _composerMeasureCtx.font = fontStyle + ' ' + fontWeight + ' ' + fontSizePx + ' ' + fontFamily;
      var sample = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
      var metrics = _composerMeasureCtx.measureText ? _composerMeasureCtx.measureText(sample) : null;
      var width = metrics ? metrics.width : NaN;
      if (!isFinite(width) || width <= 0) return fallback;
      // Conservative, not average: the reuse guard's "every line fits" test must
      // never claim a line fits when its widest-glyph rendering would wrap, so
      // the per-unit width is the max of the average and the widest common Latin
      // glyph. Overestimating width only costs an extra measure; underestimating
      // it would skip a needed one.
      var wide = _composerMeasureCtx.measureText('W');
      var wideWidth = wide && isFinite(wide.width) ? wide.width : 0;
      return Math.max(width / sample.length, wideWidth);
    } catch (err) {
      /* expected: canvas 2D context/measureText unsupported in this environment
         (e.g. jsdom without a canvas polyfill) — keep the fontSize approximation */
      return fallback;
    }
  }

  function _refreshComposerTextProjection(metrics, value) {
    if (!metrics.textMetrics || !(metrics.width > 0)) {
      metrics.wrapCapacity = null;
      metrics.projection = null;
      return;
    }
    var usableWidth = Math.max(
      1,
      metrics.width - metrics.textMetrics.paddingLeft - metrics.textMetrics.paddingRight
    );
    metrics.contentWidthPx = usableWidth;
    metrics.wrapCapacity = Math.max(1, Math.floor(usableWidth / metrics.textMetrics.charWidthPx));
    metrics.projection = _composerTextProjection(value, metrics.wrapCapacity);
  }

  // when the cache is enabled (default), the reuse decision is a
  // pure re-derivation of the row projection for the CURRENT value compared
  // against the projection recorded at the last real measure (`metrics.projection`,
  // re-anchored every time resizeComposerTextarea actually measures — see the
  // `_refreshComposerTextProjection` call after the scrollHeight read). Because
  // both sides of the comparison go through the same arithmetic model, any
  // approximation bias in that model cancels out: the model only ever answers
  // "did the row count move since the last ground-truth measurement", never
  // "what is the height" (the real measure always owns that). This intentionally
  // drops the restriction to whitespace-free ASCII appends, so
  // backspaces, spaces, punctuation, CJK/emoji and mid-string edits can all
  // reuse the cached height whenever the projected row count is unchanged.
  // Flag-off reproduces the exact gate (ASCII-append-only) so the
  // measure cache can be disabled without any other behavior change.
  // reuse gate, kept verbatim: a whitespace-free ASCII APPEND to a
  // whitespace-free current line is the one edit where char-wrap == word-wrap,
  // so the arithmetic projection is sound even on a wrapped line.
  function _legacyUnbrokenTokenAppend(metrics, value) {
    if (value.indexOf(metrics.value) !== 0) return false;
    var appended = value.slice(metrics.value.length);
    var currentLine = metrics.value.slice(metrics.value.lastIndexOf('\n') + 1);
    if (!appended || /\s/.test(appended) || /\s/.test(currentLine) || /[^\x20-\x7e]/.test(appended)) return false;
    return true;
  }

  function _canReuseComposerRows(metrics, value) {
    if (metrics.invalidated || !metrics.value || !metrics.projection || !metrics.wrapCapacity) return false;
    var projection = _composerTextProjection(value, metrics.wrapCapacity);
    if (!projection ||
        projection.newlineCount !== metrics.projection.newlineCount ||
        projection.rows !== metrics.projection.rows) return false;
    if (_composerMeasureCacheEnabled()) {
      // Word-wrap hazard guard (HEIGHT PARITY): a textarea WORD-wraps, so a
      // multi-word line wraps earlier than its width-unit count says —
      // "projected rows unchanged" does NOT imply "real rows unchanged" once any
      // line is long enough to wrap. Reuse is only sound when:
      //   (a) every line fits within the conservative capacity on BOTH sides of
      //       the edit (an unwrapped line cannot word-wrap), i.e. rows ===
      //       newlineCount + 1 for both projections; or
      //   (b) the legacy unbroken-token append rule holds (char-wrap ==
      // word-wrap for a whitespace-free tail — what made the
      //       gate sound for wrapped content).
      var bothUnwrapped = projection.rows === projection.newlineCount + 1
        && metrics.projection.rows === metrics.projection.newlineCount + 1;
      if (!bothUnwrapped && !_legacyUnbrokenTokenAppend(metrics, value)) return false;
    } else if (!_legacyUnbrokenTokenAppend(metrics, value)) {
      return false;
    }
    metrics.value = value;
    metrics.projection = projection;
    return true;
  }

  function _scheduleComposerLayoutResize(textarea, metrics) {
    // First-call-wins, unlike the latest-wins sites: requestOwnerFrame keeps the pending frame in
    // metrics.resizeFrame, so a non-zero slot means a frame is already armed and this call is a no-op.
    if (metrics.resizeFrame) return;
    requestOwnerFrame(metrics, 'resizeFrame', function() {
      if (metrics.invalidated) resizeComposerTextarea(textarea);
    });
  }

  var _composerLayoutObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(function(entries) {
        var changes = new Map();
        entries.forEach(function(entry) {
          var textarea = entry.target && entry.target._ctmComposerLayoutTextarea
            ? entry.target._ctmComposerLayoutTextarea
            : entry.target;
          var next = changes.get(textarea);
          if (!next) {
            next = {};
            changes.set(textarea, next);
          }
          if (entry.target === textarea) {
            next.width = Number(entry.contentRect && entry.contentRect.width || 0);
          } else {
            next.rootHeight = Number(entry.contentRect && entry.contentRect.height || 0);
          }
        });
        changes.forEach(function(next, textarea) {
          var metrics = _composerLayoutStates.get(textarea);
          if (!metrics) return;
          var changed = false;
          if (Object.prototype.hasOwnProperty.call(next, 'width')) {
            if (metrics.width === null) {
              metrics.width = next.width;
              _refreshComposerTextProjection(metrics, metrics.value);
            } else if (metrics.width !== next.width) {
              metrics.width = next.width;
              _refreshComposerTextProjection(metrics, metrics.value);
              changed = true;
            }
          }
          if (Object.prototype.hasOwnProperty.call(next, 'rootHeight')) {
            if (metrics.rootHeight === null) {
              metrics.rootHeight = next.rootHeight;
              var id = composerSessionId(textarea);
              var ws = id ? getState(id) : null;
              var trueMax = composerHeightBounds(id, textarea, metrics).max;
              var preferred = ws && ws.composerHeightPx != null ? Number(ws.composerHeightPx) : 0;
              if (Number(metrics.lastHeight || 0) > trueMax || preferred > trueMax) changed = true;
            } else if (metrics.rootHeight !== next.rootHeight) {
              metrics.rootHeight = next.rootHeight;
              changed = true;
            }
          }
          if (!changed) return;
          metrics.invalidated = true;
          _scheduleComposerLayoutResize(textarea, metrics);
        });
      })
    : null;

  function _composerLayoutState(textarea) {
    var metrics = _composerLayoutStates.get(textarea);
    if (metrics) return metrics;
    metrics = {
      value: null,
      width: null,
      rootHeight: null,
      cssBounds: null,
      textMetrics: null,
      wrapCapacity: null,
      projection: null,
      lastScrollHeight: null,
      appliedHeight: null,
      invalidated: true,
      resizeFrame: null,
      lastHeight: COMPOSER_HEIGHT_DEFAULT_PX,
      // named cache fields -- kept in
      // sync with (and currently redundant with) width/textMetrics/projection/
      // lastHeight above; exposed under these names for readability and so a
      // future consumer doesn't have to reverse-engineer the aliasing.
      contentWidthPx: null,
      charWidthPx: null,
      lineHeightPx: null,
      paddingPx: null,
      rowsAtLastMeasure: null,
      heightAtLastMeasure: null
    };
    _composerLayoutStates.set(textarea, metrics);
    var root = textarea && textarea.closest ? textarea.closest('.memda-session') : null;
    if (_composerLayoutObserver && !_composerLayoutObserved.has(textarea)) {
      _composerLayoutObserved.add(textarea);
      _composerLayoutObserver.observe(textarea);
      if (root) {
        root._ctmComposerLayoutTextarea = textarea;
        if (!_composerLayoutObserved.has(root)) {
          _composerLayoutObserved.add(root);
          _composerLayoutObserver.observe(root);
        }
      }
    }
    if (typeof WeakRef === 'function') _composerLayoutFontRefs.add(new WeakRef(textarea));
    if (!_composerLayoutFontHooked && document.fonts && document.fonts.addEventListener) {
      _composerLayoutFontHooked = true;
      document.fonts.addEventListener('loadingdone', function() {
        _composerLayoutFontRefs.forEach(function(ref) {
          var input = ref.deref();
          if (!input) {
            _composerLayoutFontRefs.delete(ref);
            return;
          }
          var state = _composerLayoutStates.get(input);
          if (!state) return;
          state.cssBounds = null;
          state.textMetrics = null;
          state.wrapCapacity = null;
          state.projection = null;
          state.charWidthPx = null;
          state.lineHeightPx = null;
          state.paddingPx = null;
          state.invalidated = true;
          _scheduleComposerLayoutResize(input, state);
        });
      });
    }
    return metrics;
  }

  function composerSessionId(textarea) {
    var root = textarea && textarea.closest ? textarea.closest('.memda-session') : null;
    return root && root.id && root.id.indexOf('memda-session-') === 0
      ? root.id.slice('memda-session-'.length)
      : '';
  }

  function composerHeightBounds(id, textarea, metrics) {
    metrics = metrics || (textarea ? _composerLayoutState(textarea) : null);
    var rootHeight = Number(metrics && metrics.rootHeight || 0);
    var maxByViewport = rootHeight > 0 ? Math.floor(rootHeight * 0.48) : COMPOSER_HEIGHT_MAX_PX;
    var maxHeight = Math.max(COMPOSER_HEIGHT_MIN_PX, Math.min(COMPOSER_HEIGHT_MAX_PX, maxByViewport || COMPOSER_HEIGHT_MAX_PX));
    return { min: COMPOSER_HEIGHT_MIN_PX, max: maxHeight };
  }

  function clampComposerHeight(id, textarea, height, bounds) {
    bounds = bounds || composerHeightBounds(id, textarea);
    var value = Number(height);
    if (!isFinite(value)) value = COMPOSER_HEIGHT_DEFAULT_PX;
    return Math.max(bounds.min, Math.min(bounds.max, value));
  }

  function syncComposerResizeHandle(id, textarea, height, bounds) {
    var root = document.getElementById('memda-session-' + id);
    if (!root) return;
    var handle = root.querySelector('.memda-composer-resize');
    if (!handle) return;
    var metrics = textarea ? _composerLayoutState(textarea) : null;
    bounds = bounds || composerHeightBounds(id, textarea, metrics);
    height = Number(height || metrics && metrics.lastHeight || COMPOSER_HEIGHT_DEFAULT_PX);
    height = clampComposerHeight(id, textarea, height, bounds);
    handle.setAttribute('aria-valuemin', String(bounds.min));
    handle.setAttribute('aria-valuemax', String(bounds.max));
    handle.setAttribute('aria-valuenow', String(Math.round(height)));
    handle.setAttribute('aria-valuetext', 'Composer height ' + Math.round(height) + ' pixels');
  }

  function setComposerHeightPreference(id, textarea, height, opts) {
    var ws = getState(id);
    if (!textarea || !ws) return;
    var next = clampComposerHeight(id, textarea, height);
    ws.composerHeightPx = next;
    if (!opts || opts.persist !== false) saveComposerHeight(next);
    _composerLayoutState(textarea).invalidated = true;
    resizeComposerTextarea(textarea);
  }

  function resetComposerHeightPreference(id, textarea) {
    var ws = getState(id);
    if (!textarea || !ws) return;
    ws.composerHeightPx = null;
    clearSavedComposerHeight();
    _composerLayoutState(textarea).invalidated = true;
    resizeComposerTextarea(textarea);
  }

  function resizeComposerTextarea(textarea) {
    return _ctmApplySpanMeasure('composer-resize', 0, function () {
    if (!textarea) return;
    var id = composerSessionId(textarea);
    var ws = id ? getState(id) : null;
    var metrics = _composerLayoutState(textarea);
    var value = String(textarea.value || '');
    if (metrics.appliedHeight !== null && textarea.style.height !== metrics.appliedHeight) {
      metrics.invalidated = true;
    }
    if (!metrics.invalidated && metrics.value === value) return;
    if (_canReuseComposerRows(metrics, value)) return;
    if (!metrics.cssBounds) {
      var computed = window.getComputedStyle ? window.getComputedStyle(textarea) : null;
      var minHeight = computed ? parseFloat(computed.minHeight) : 44;
      var maxHeight = computed ? parseFloat(computed.maxHeight) : 260;
      if (!isFinite(minHeight) || minHeight <= 0) minHeight = 44;
      if (!isFinite(maxHeight) || maxHeight <= 0) maxHeight = 260;
      metrics.cssBounds = { min: minHeight, max: maxHeight };
      var fontSize = computed ? parseFloat(computed.fontSize) : 16;
      if (!isFinite(fontSize) || fontSize <= 0) fontSize = 16;
      // charWidthPx: one hidden canvas measureText per font/width epoch (not
      // per keystroke) -- falls back to the fontSize approximation
      // when canvas text metrics aren't available.
      // Flag-off keeps the fontSize approximation exactly (the measured
      // width would otherwise change flag-off wrapCapacity behavior too).
      var charWidthPx = _composerMeasureCacheEnabled()
        ? _composerMeasureCharWidthPx(computed, Math.max(1, fontSize))
        : Math.max(1, fontSize);
      var lineHeightPx = computed ? parseFloat(computed.lineHeight) : NaN;
      if (!isFinite(lineHeightPx) || lineHeightPx <= 0) lineHeightPx = fontSize * 1.2;
      var paddingTop = computed ? parseFloat(computed.paddingTop) || 0 : 0;
      var paddingBottom = computed ? parseFloat(computed.paddingBottom) || 0 : 0;
      metrics.textMetrics = {
        charWidthPx: Math.max(1, charWidthPx),
        paddingLeft: computed ? parseFloat(computed.paddingLeft) || 0 : 0,
        paddingRight: computed ? parseFloat(computed.paddingRight) || 0 : 0
      };
      metrics.charWidthPx = metrics.textMetrics.charWidthPx;
      metrics.lineHeightPx = lineHeightPx;
      metrics.paddingPx = paddingTop + paddingBottom;
      _refreshComposerTextProjection(metrics, value);
    }
    var minHeight = metrics.cssBounds.min;
    var maxHeight = metrics.cssBounds.max;
    var composerBounds = composerHeightBounds(id, textarea, metrics);
    textarea.style.height = 'auto';
    var preferredHeight = null;
    var effectiveMaxHeight = maxHeight;
    if (ws && ws.composerHeightPx != null) {
      preferredHeight = clampComposerHeight(id, textarea, ws.composerHeightPx, composerBounds);
      effectiveMaxHeight = Math.min(composerBounds.max, Math.max(maxHeight, preferredHeight));
    }
    var scrollHeight = textarea.scrollHeight;
    var next = Math.max(minHeight, Math.min(scrollHeight, effectiveMaxHeight));
    if (preferredHeight != null) next = Math.min(effectiveMaxHeight, Math.max(preferredHeight, next));
    textarea.style.height = next + 'px';
    var scrollable = scrollHeight > next + 1;
    textarea.classList.toggle('is-scrollable', scrollable);
    textarea.style.overflowY = scrollable ? 'auto' : 'hidden';
    metrics.value = value;
    metrics.lastScrollHeight = scrollHeight;
    metrics.appliedHeight = textarea.style.height;
    _refreshComposerTextProjection(metrics, value);
    metrics.lastHeight = next;
    // Re-anchor: metrics.projection (recomputed above from the value we just
    // measured) now IS the arithmetic anchor future keystrokes compare
    // against, so any drift between the arithmetic model and the real DOM
    // measurement never leaks into the skip/measure decision. Named after
    // the cache fields, for readability.
    metrics.rowsAtLastMeasure = metrics.projection ? metrics.projection.rows : null;
    metrics.heightAtLastMeasure = next;
    metrics.invalidated = false;
    if (id) syncComposerResizeHandle(id, textarea, next, composerBounds);
    });
  }

  var _composerPreviewSchedules = {};

  function _cancelComposerPreviewSchedule(id) {
    var pending = _composerPreviewSchedules[id];
    if (!pending) return;
    pending.seq += 1;
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.frame) cancelAnimationFrame(pending.frame);
    delete _composerPreviewSchedules[id];
  }

  function _renderComposerPreviewNow(id) {
    var ws = getState(id);
    var root = document.getElementById('memda-session-' + id);
    if (!ws || !root) return;
    var preview = root.querySelector('.memda-md-preview');
    var textarea = root.querySelector('.memda-input');
    var btn = root.querySelector('.memda-md-btn[data-md-action="preview"]');
    if (!preview) return;
    var open = !!ws.composerPreviewOpen;
    preview.hidden = !open;
    preview.classList.toggle('open', open);
    if (btn) {
      btn.classList.toggle('active', open);
      btn.setAttribute('aria-pressed', open ? 'true' : 'false');
    }
    if (!open) return;
    var text = textarea ? textarea.value : '';
    if (!String(text || '').trim()) {
      preview.innerHTML = '<div class="memda-md-preview-empty">Markdown preview appears here as you write.</div>';
    } else {
      preview.innerHTML = renderMarkdown(text);
      addCopyButtonsToBlocks(preview);
    }
  }

  function syncComposerPreview(id, opts) {
    opts = opts || {};
    var ws = getState(id);
    var root = document.getElementById('memda-session-' + id);
    if (!ws || !root) return;
    var preview = root.querySelector('.memda-md-preview');
    var btn = root.querySelector('.memda-md-btn[data-md-action="preview"]');
    var open = !!ws.composerPreviewOpen;
    if (preview) {
      preview.hidden = !open;
      preview.classList.toggle('open', open);
    }
    if (btn) {
      btn.classList.toggle('active', open);
      btn.setAttribute('aria-pressed', open ? 'true' : 'false');
    }
    if (!open) {
      _cancelComposerPreviewSchedule(id);
      return;
    }
    if (!opts.inputDriven) {
      _cancelComposerPreviewSchedule(id);
      _renderComposerPreviewNow(id);
      return;
    }
    _cancelComposerPreviewSchedule(id);
    var pending = { seq: 1, timer: null, frame: null };
    _composerPreviewSchedules[id] = pending;
    pending.timer = setTimeout(function() {
      pending.timer = null;
      pending.frame = requestAnimationFrame(function() {
        pending.frame = null;
        if (_composerPreviewSchedules[id] !== pending || pending.seq !== 1) return;
        delete _composerPreviewSchedules[id];
        _renderComposerPreviewNow(id);
      });
    }, 150);
  }

  function snapshotComposerTextarea(textarea) {
    if (!textarea) return null;
    var value = textarea.value || '';
    var start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : value.length;
    var end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : start;
    start = Math.max(0, Math.min(start, value.length));
    end = Math.max(0, Math.min(end, value.length));
    return {
      value: value,
      selectionStart: start,
      selectionEnd: end,
      focused: document.activeElement === textarea,
      updatedAt: Date.now()
    };
  }

  function cloneComposerSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return null;
    var value = typeof snapshot.value === 'string' ? snapshot.value : '';
    var start = typeof snapshot.selectionStart === 'number' ? snapshot.selectionStart : value.length;
    var end = typeof snapshot.selectionEnd === 'number' ? snapshot.selectionEnd : start;
    start = Math.max(0, Math.min(start, value.length));
    end = Math.max(0, Math.min(end, value.length));
    return {
      value: value,
      selectionStart: start,
      selectionEnd: end,
      focused: snapshot.focused === true,
      updatedAt: typeof snapshot.updatedAt === 'number' ? snapshot.updatedAt : Date.now()
    };
  }

  // ---------- DB-backed composer draft persistence ----------
  // Pure adoption/save policy lives in public/js/memda-draft-policy.js
  // (dual browser+node module) so it stays testable without DOM/fetch.
  function _memdaDraftPolicy() {
    return (typeof window !== 'undefined' && window.MemdaDraftPolicy) || null;
  }

  function memdaDraftApiUrl(sessionId) {
    return '/api/memda-draft/' + encodeURIComponent(sessionId);
  }

  function _memdaDraftHeaders() {
    var headers = { 'Content-Type': 'application/json' };
    if (typeof state !== 'undefined' && state && state.token) headers.Authorization = 'Bearer ' + state.token;
    return headers;
  }

  function cancelPendingDraftSave(id) {
    var timer = _memdaDraftSaveTimers[id];
    if (timer) {
      clearTimeout(timer);
      delete _memdaDraftSaveTimers[id];
    }
  }

  // Fire-and-forget PUT, no debounce. Used for the immediate clear-on-send
  // path and as the tail end of the debounced save.
  function persistMemdaDraftNow(id, text) {
    var ws = getState(id);
    var policy = _memdaDraftPolicy();
    var now = Date.now();
    var payload = policy ? policy.draftSavePayload(text, now) : { text: String(text || ''), updatedAt: now };
    if (ws) ws._draftPersistedText = payload.text;
    try {
      fetch(memdaDraftApiUrl(id), {
        method: 'PUT',
        headers: _memdaDraftHeaders(),
        body: JSON.stringify(payload)
      }).catch(window.ClientErrors.tail('memda-draft-save'));
    } catch (error) {
      window.ClientErrors.report('memda-draft-save', error, { sessionId: id });
    }
  }

  // Debounced save hooked off the single choke point (rememberComposerSnapshot)
  // that already tracks every value change to the composer, whether from
  // typing, history recall, or programmatic edits. Only schedules a write
  // when the text actually differs from what this client last persisted for
  // this session, so idle re-renders never trigger a PUT.
  function scheduleMemdaDraftSave(id, text) {
    var ws = getState(id);
    if (!ws) return;
    if (ws._draftPersistedText === text) return;
    // Nothing persisted yet this page-load and nothing typed: there is nothing
    // to clear. Without this, the first captureComposerState of the page (any
    // websocket-driven re-render) would schedule an empty PUT that races — and
    // can erase — the stored draft the adopt-on-open GET is about to return.
    if (ws._draftPersistedText === undefined && text === '') return;
    cancelPendingDraftSave(id);
    var policy = _memdaDraftPolicy();
    var debounceMs = policy ? policy.DRAFT_SAVE_DEBOUNCE_MS : 600;
    _memdaDraftSaveTimers[id] = setTimeout(function() {
      delete _memdaDraftSaveTimers[id];
      persistMemdaDraftNow(id, text);
    }, debounceMs);
  }

  // Flush every session with unpersisted composer text, via sendBeacon where
  // available (survives the page unloading before a normal fetch would
  // complete), falling back to a keepalive fetch. Called on visibilitychange
  // -> hidden and pagehide so a reload right after typing still saves.
  function _flushMemdaDraftBeacon(id, text) {
    var policy = _memdaDraftPolicy();
    var now = Date.now();
    var payload = policy ? policy.draftSavePayload(text, now) : { text: String(text || ''), updatedAt: now };
    var url = memdaDraftApiUrl(id);
    var sent = false;
    var beaconFailed = false;
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      try {
        var blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
        sent = navigator.sendBeacon(url, blob);
      } catch (_) {
        beaconFailed = true;
        window.ClientErrors.expected('unload:memda-draft-beacon');
        sent = false;
      }
      if (!sent && !beaconFailed) window.ClientErrors.expected('unload:memda-draft-beacon');
    }
    if (!sent) {
      try {
        fetch(url, {
          method: 'PUT',
          headers: _memdaDraftHeaders(),
          body: JSON.stringify(payload),
          keepalive: true
        }).catch(function() {
          window.ClientErrors.expected('unload:memda-draft-keepalive');
        });
      } catch (_) {
        window.ClientErrors.expected('unload:memda-draft-keepalive');
      }
    }
    var ws = getState(id);
    if (ws) ws._draftPersistedText = payload.text;
  }

  function flushAllPendingMemdaDrafts() {
    if (!state || !state.sessions || typeof state.sessions.forEach !== 'function') return;
    state.sessions.forEach(function(s, id) {
      var ws = s && s.memdaState;
      if (!ws) return;
      var text = ws.composerDraft && typeof ws.composerDraft.value === 'string' ? ws.composerDraft.value : '';
      if (ws._draftPersistedText === text) return;
      cancelPendingDraftSave(id);
      _flushMemdaDraftBeacon(id, text);
    });
  }

  function rememberComposerSnapshot(id, snapshot) {
    var ws = getState(id);
    var normalized = cloneComposerSnapshot(snapshot);
    if (!ws || !normalized) return normalized;
    ws.composerDraft = normalized;
    scheduleMemdaDraftSave(id, normalized.value);
    if (typeof window._ctmSetLifecycleDraft === 'function') {
      window._ctmSetLifecycleDraft(id, !!normalized.value, { immediate: !normalized.value });
    }
    return normalized;
  }

  function rememberComposerTextarea(id, textarea) {
    if (!textarea) return null;
    return rememberComposerSnapshot(id, snapshotComposerTextarea(textarea));
  }

  function rememberComposerSelection(id, textarea) {
    var ws = getState(id);
    var stored = ws && cloneComposerSnapshot(ws.composerDraft);
    if (!ws || !textarea || !stored) return stored;
    var start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : stored.selectionStart;
    var end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : start;
    start = Math.max(0, Math.min(start, stored.value.length));
    end = Math.max(0, Math.min(end, stored.value.length));
    stored.selectionStart = start;
    stored.selectionEnd = end;
    stored.focused = document.activeElement === textarea;
    stored.updatedAt = Date.now();
    ws.composerDraft = stored;
    return stored;
  }

  function storedComposerSnapshot(id) {
    var ws = getState(id);
    return ws ? cloneComposerSnapshot(ws.composerDraft) : null;
  }

  function clearComposerDraft(id, textarea) {
    var snapshot = { value: '', selectionStart: 0, selectionEnd: 0, focused: !!(textarea && document.activeElement === textarea), updatedAt: Date.now() };
    rememberComposerSnapshot(id, snapshot);
    // an explicit clear (send) always forces a real measure on the
    // next resizeComposerTextarea call, rather than trusting the row-count
    // projection to decide -- belt-and-suspenders since a clear is a rare,
    // user-visible transition where correctness matters more than the single
    // saved measure.
    if (textarea) _composerLayoutState(textarea).invalidated = true;
    // Clearing (send) is explicit user intent — flush immediately instead of
    // waiting out the debounce, so a fast reload right after sending never
    // resurrects the message that was just sent.
    cancelPendingDraftSave(id);
    persistMemdaDraftNow(id, '');
    var ws = getState(id);
    if (ws) {
      ws.inputHistoryIdx = -1;
      ws.inputDraft = '';
    }
  }

  function syncComposerChrome(id, textarea) {
    rememberComposerTextarea(id, textarea);
    resizeComposerTextarea(textarea);
    syncComposerPreview(id, { inputDriven: true });
  }

  // "restore on open": the FIRST time a session's composer is built
  // (fresh textarea, nothing typed yet either live or in memory), check the
  // server for a draft saved from a previous page load. Re-checks the live
  // textarea value at response time (not just the value captured when the
  // fetch was fired) since the user may have started typing while the
  // request was in flight — never clobber that.
  function _maybeAdoptServerDraft(id, textarea) {
    if (!textarea) return;
    var ws = getState(id);
    var localText = textarea.value || '';
    var draftText = ws && ws.composerDraft && typeof ws.composerDraft.value === 'string' ? ws.composerDraft.value : '';
    if (localText.trim() !== '' || draftText.trim() !== '') return;
    fetch(memdaDraftApiUrl(id), { cache: 'no-store' })
      .then(function(resp) { return resp.ok ? resp.json() : null; })
      .then(function(data) {
        if (!data) return;
        var root = document.getElementById('memda-session-' + id);
        var liveTextarea = root && root.querySelector ? root.querySelector('.memda-input') : null;
        if (!liveTextarea) return;
        var serverText = typeof data.text === 'string' ? data.text : '';
        var policy = _memdaDraftPolicy();
        var adopt = policy
          ? policy.shouldAdoptServerDraft({ localText: liveTextarea.value || '', serverText: serverText, serverUpdatedAt: data.updatedAt })
          : ((liveTextarea.value || '').trim() === '' && serverText !== '');
        if (!adopt) return;
        // Mark as already-persisted BEFORE mutating the textarea so the
        // rememberComposerSnapshot() call inside syncComposerChrome doesn't
        // immediately schedule a redundant re-save of the text we just
        // adopted from the server.
        var freshWs = getState(id);
        if (freshWs) freshWs._draftPersistedText = serverText;
        liveTextarea.value = serverText;
        syncComposerChrome(id, liveTextarea);
      })
      .catch(function() {});
  }

  function createComposerResizeHandle(id) {
    var handle = document.createElement('div');
    handle.className = 'memda-composer-resize';
    handle.id = 'memda-composer-resize-' + id;
    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-orientation', 'horizontal');
    handle.setAttribute('aria-label', 'Resize Memda composer');
    handle.setAttribute('aria-controls', 'memda-input-' + id);
    handle.tabIndex = 0;
    handle.title = 'Drag to set the minimum composer height. Double-click to reset.';
    var grip = document.createElement('span');
    grip.className = 'memda-composer-resize-grip';
    grip.setAttribute('aria-hidden', 'true');
    handle.appendChild(grip);

    function textarea() {
      var root = document.getElementById('memda-session-' + id);
      return root && root.querySelector ? root.querySelector('.memda-input') : null;
    }

    handle.addEventListener('pointerdown', function(event) {
      if (event.button != null && event.button !== 0) return;
      var input = textarea();
      if (!input) return;
      event.preventDefault();
      var startY = event.clientY;
      var startHeight = input.getBoundingClientRect().height;
      handle.classList.add('dragging');
      document.body.classList.add('memda-composer-resizing');
      try { handle.setPointerCapture(event.pointerId); } catch (_) {}

      var onMove = function(moveEvent) {
        var next = startHeight + (startY - moveEvent.clientY);
        setComposerHeightPreference(id, input, next, { persist: false });
      };
      var onEnd = function(upEvent) {
        var finalInput = textarea();
        if (finalInput) {
          var finalHeight = finalInput.getBoundingClientRect().height;
          setComposerHeightPreference(id, finalInput, finalHeight, { persist: true });
        }
        handle.classList.remove('dragging');
        document.body.classList.remove('memda-composer-resizing');
        try { handle.releasePointerCapture(upEvent.pointerId); } catch (_) {}
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onEnd);
        handle.removeEventListener('pointercancel', onEnd);
      };

      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onEnd);
      handle.addEventListener('pointercancel', onEnd);
    });

    handle.addEventListener('keydown', function(event) {
      var input = textarea();
      if (!input) return;
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        var delta = event.key === 'ArrowUp' ? COMPOSER_HEIGHT_STEP_PX : -COMPOSER_HEIGHT_STEP_PX;
        setComposerHeightPreference(id, input, input.getBoundingClientRect().height + delta);
      } else if (event.key === 'Home') {
        event.preventDefault();
        setComposerHeightPreference(id, input, composerHeightBounds(id, input).min);
      } else if (event.key === 'End') {
        event.preventDefault();
        setComposerHeightPreference(id, input, composerHeightBounds(id, input).max);
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        resetComposerHeightPreference(id, input);
      }
    });

    handle.addEventListener('dblclick', function(event) {
      event.preventDefault();
      var input = textarea();
      if (input) resetComposerHeightPreference(id, input);
    });

    return handle;
  }

  function captureComposerState(id) {
    var root = document.getElementById('memda-session-' + id);
    var textarea = root && root.querySelector ? root.querySelector('.memda-input') : null;
    if (!textarea) return null;
    var ws = getState(id);
    // Remember which physical node this snapshot came from (persistent
    // composer): restoreComposerState uses this to detect "the textarea never
    // actually went away" and skip clobbering live typing with a stale value.
    if (ws) ws._composerCaptureEpoch = textarea.dataset.composerEpoch || null;
    return rememberComposerTextarea(id, textarea);
  }

  function restoreComposerState(id, snapshot) {
    var root = document.getElementById('memda-session-' + id);
    var textarea = root && root.querySelector ? root.querySelector('.memda-input') : null;
    if (!textarea) return;
    var ws = getState(id);
    // The composer textarea now persists across renderSession calls —
    // if this is the SAME node that existed when the snapshot was captured
    // (same epoch stamp), it already holds whatever the user has typed since,
    // so restoring would overwrite live text with a stale snapshot. Only skip
    // when we can prove it's the same node; a genuinely rebuilt textarea
    // (first render, container recreated) carries a different/absent epoch
    // and restores normally.
    if (ws && ws._composerCaptureEpoch && textarea.dataset.composerEpoch === ws._composerCaptureEpoch) {
      return;
    }
    var restore = cloneComposerSnapshot(snapshot) || storedComposerSnapshot(id);
    if (!restore) return;
    textarea.value = restore.value || '';
    syncComposerChrome(id, textarea);
    try {
      textarea.setSelectionRange(
        Math.min(restore.selectionStart || 0, textarea.value.length),
        Math.min(restore.selectionEnd || restore.selectionStart || 0, textarea.value.length)
      );
    } catch (_) {}
    rememberComposerTextarea(id, textarea);
    if (restore.focused) {
      try { textarea.focus(); } catch (_) {}
    }
  }

  function setTextareaValue(textarea, value) {
    textarea.value = value || '';
    syncComposerChrome(composerSessionId(textarea), textarea);
    var pos = textarea.value.length;
    try { textarea.setSelectionRange(pos, pos); } catch (_) {}
  }

  function recallInputHistory(id, textarea, dir) {
    var ws = getState(id);
    if (!ws || !textarea || !Array.isArray(ws.inputHistory) || ws.inputHistory.length === 0) return false;
    var browsingHistory = ws.inputHistoryIdx !== -1;
    if (dir < 0) {
      if (!canRecallHistory(textarea, 'ArrowUp', browsingHistory)) return false;
      if (!browsingHistory && (textarea.value || '').length > 0) return false;
      if (ws.inputHistoryIdx === -1) {
        ws.inputDraft = serializeInputHistoryEntry(normalizeInputHistoryEntry(textarea.value, ws.inputAttachments));
        ws.inputHistoryIdx = 0;
      } else if (ws.inputHistoryIdx < ws.inputHistory.length - 1) {
        ws.inputHistoryIdx++;
      }
      applyInputHistoryEntry(id, ws, textarea, ws.inputHistory[ws.inputHistoryIdx]);
      return true;
    }
    if (!canRecallHistory(textarea, 'ArrowDown', browsingHistory) || ws.inputHistoryIdx === -1) return false;
    ws.inputHistoryIdx--;
    if (ws.inputHistoryIdx < 0) {
      ws.inputHistoryIdx = -1;
      applyInputHistoryEntry(id, ws, textarea, ws.inputDraft || '');
      ws.inputDraft = '';
    } else {
      applyInputHistoryEntry(id, ws, textarea, ws.inputHistory[ws.inputHistoryIdx]);
    }
    return true;
  }

  function shouldProtectDraftHistoryArrow(id, textarea, key) {
    var ws = getState(id);
    if (!ws || !textarea || !Array.isArray(ws.inputHistory) || ws.inputHistory.length === 0) return false;
    if (ws.inputHistoryIdx !== -1) return false;
    if (!(textarea.value || '').length) return false;
    return canRecallHistory(textarea, key, false);
  }

  function resetInputHistoryBrowse(ws) {
    if (!ws) return;
    ws.inputHistoryIdx = -1;
    ws.inputDraft = '';
  }

  function appendAttachmentReferences(text, attachments) {
    if (!attachments || !attachments.length) return text;
    var base = String(text || '').trim();
    var labels = attachments.map(function(a, i) {
      return a && a.label ? a.label : '[Image #' + (i + 1) + ']';
    });
    var missing = labels.filter(function(label) {
      return base.indexOf(label) < 0;
    });
    return (base + (missing.length ? ' ' + missing.join(' ') : '')).trim();
  }

  function shouldFocusComposer(id) {
    return state && state.activeTab === id;
  }

  function shouldPreserveExternalEditingFocus() {
    var active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) return false;
    try {
      if (typeof window.shouldPreserveUserFocus === 'function') return !!window.shouldPreserveUserFocus();
    } catch (_) {}
    var tag = (active.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') {
      var type = (active.getAttribute('type') || 'text').toLowerCase();
      return ['button', 'checkbox', 'hidden', 'image', 'radio', 'reset', 'submit'].indexOf(type) < 0;
    }
    if (active.isContentEditable) return true;
    return !!(active.closest && active.closest('[contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"], .ProseMirror, .cm-editor'));
  }

  function shouldPreserveSessionHeaderFocus(id) {
    var active = document.activeElement;
    if (!active || typeof active.closest !== 'function') return false;
    var header = active.closest('.memda-session-header');
    return !!(header && header.dataset && header.dataset.sessionId === id);
  }

  function focusInput(id, opts) {
    opts = opts || {};
    if (!shouldFocusComposer(id)) return;
    if (!opts.force && (shouldPreserveExternalEditingFocus() || shouldPreserveSessionHeaderFocus(id))) return;
    var container = document.getElementById('memda-session-' + id);
    if (!container) return;
    var input = container.querySelector('.memda-input');
    if (!input || input.disabled) return;
    // the slot lives on the session the focus belongs to (the container is the
    // per-session fallback if the session object is already gone).
    var focusSession = state && state.sessions && typeof state.sessions.get === 'function' ? state.sessions.get(id) : null;
    requestOwnerFrame(focusSession || container, '_focusInputRaf', function focusMemdaInputFrame() {
      if (!shouldFocusComposer(id) || input.disabled) return;
      if (!opts.force && (shouldPreserveExternalEditingFocus() || shouldPreserveSessionHeaderFocus(id))) return;
      try { input.focus({ preventScroll: true }); } catch (_) { input.focus(); }
    });
  }

  function isMemdaSessionVisible(id) {
    var root = document.getElementById('memda-session-' + id);
    if (state && state.activeTab === id) return true;
    if (root && root.classList && root.classList.contains('active')) return true;
    try {
      if (typeof isSessionVisibleInSplit === 'function' && isSessionVisibleInSplit(id)) return true;
    } catch (_) {}
    return false;
  }

  var MEMDA_ACTIVITY_ANNOUNCEMENTS = {
    waiting: 'Memda is waiting for the first model event.',
    reasoning: 'Memda shared a reasoning summary.',
    tool_call: 'Memda is using a tool.',
    answer: 'Memda is answering.',
    completed: 'Memda completed.'
  };

  function ensureMemdaActivityLiveRegion(id) {
    var regionId = 'memda-activity-announcer-' + id;
    var region = document.getElementById(regionId);
    if (region) return region;
    var root = document.getElementById('memda-session-' + id);
    if (!root) return null;
    region = document.createElement('div');
    region.id = regionId;
    region.className = 'memda-visually-hidden memda-activity-announcer';
    region.setAttribute('role', 'status');
    region.setAttribute('aria-live', 'polite');
    region.setAttribute('aria-atomic', 'true');
    root.appendChild(region);
    return region;
  }

  function clearMemdaActivityAnnouncementQueue(ws) {
    if (!ws) return;
    if (ws._activityAnnouncementTimer) clearTimeout(ws._activityAnnouncementTimer);
    ws._activityAnnouncementTimer = null;
    ws._activityAnnouncementQueue = [];
  }

  function emitMemdaActivityAnnouncement(id, ws, item) {
    if (!ws || !item || !isMemdaSessionVisible(id)) return false;
    var region = ensureMemdaActivityLiveRegion(id);
    if (!region) return false;
    region.textContent = item.text;
    ws._activityAnnouncementAt = Date.now();
    ws._activityAnnouncementLastPhase = item.phase;
    return true;
  }

  function scheduleMemdaActivityAnnouncement(id, ws) {
    if (!ws || ws._activityAnnouncementTimer || !ws._activityAnnouncementQueue
        || !ws._activityAnnouncementQueue.length) return;
    var elapsed = Date.now() - Number(ws._activityAnnouncementAt || 0);
    var delay = Math.max(0, MEMDA_ACTIVITY_ANNOUNCE_THROTTLE_MS - elapsed);
    ws._activityAnnouncementTimer = setTimeout(function() {
      ws._activityAnnouncementTimer = null;
      if (!isMemdaSessionVisible(id)) {
        ws._activityAnnouncementQueue = [];
        return;
      }
      var item = ws._activityAnnouncementQueue.shift();
      if (item) emitMemdaActivityAnnouncement(id, ws, item);
      scheduleMemdaActivityAnnouncement(id, ws);
    }, delay);
  }

  function announceMemdaActivityPhase(id, wsOrPhase, maybePhase) {
    var ws = maybePhase == null ? getState(id) : wsOrPhase;
    var phase = maybePhase == null ? wsOrPhase : maybePhase;
    var text = MEMDA_ACTIVITY_ANNOUNCEMENTS[phase];
    if (!ws || !text) return false;
    if (!isMemdaSessionVisible(id)) {
      clearMemdaActivityAnnouncementQueue(ws);
      return false;
    }
    if (ws._activityAnnouncementLatestPhase === phase) return false;
    ws._activityAnnouncementLatestPhase = phase;
    if (!ws._activityAnnouncementTimer
        && (!ws._activityAnnouncementQueue || !ws._activityAnnouncementQueue.length)
        && (!ws._activityAnnouncementAt
          || Date.now() - Number(ws._activityAnnouncementAt) >= MEMDA_ACTIVITY_ANNOUNCE_THROTTLE_MS)) {
      return emitMemdaActivityAnnouncement(id, ws, { phase: phase, text: text });
    }
    if (!Array.isArray(ws._activityAnnouncementQueue)) ws._activityAnnouncementQueue = [];
    ws._activityAnnouncementQueue.push({ phase: phase, text: text });
    scheduleMemdaActivityAnnouncement(id, ws);
    return true;
  }

  function memdaActivityPhaseForProgressEvent(ev) {
    var type = String(ev && ev.type || '');
    if (type === 'turn_state' || type === 'thinking') return 'waiting';
    if (type === 'reasoning_delta') return 'reasoning';
    if (type === 'tool_call') return toolEventName(ev) === 'think' ? 'reasoning' : 'tool_call';
    if (type === 'skill_loaded' || type === 'skill_load_failed') return 'tool_call';
    if (type === 'text_delta') return 'answer';
    return '';
  }

  function nextFrame(fn) {
    if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(fn);
    return setTimeout(fn, 16);
  }

  // One pending two-frame release per Memda session. Every queued release still runs (each carries
  // its own token and afterRelease), but a hidden page holds one frame pair per `ws` instead of one
  // per message render (an idle-wake rAF backlog). The inner frame clears the slot
  // BEFORE draining, so a release requested from inside afterRelease schedules a fresh pair.
  function queueMemdaScrollGuardRelease(ws, release) {
    if (!ws || typeof release !== 'function') return;
    if (!Array.isArray(ws._scrollGuardReleaseQueue)) ws._scrollGuardReleaseQueue = [];
    ws._scrollGuardReleaseQueue.push(release);
    if (ws._scrollGuardReleaseFrame) return;
    ws._scrollGuardReleaseFrame = nextFrame(function() {
      nextFrame(function() {
        ws._scrollGuardReleaseFrame = 0;
        var pending = ws._scrollGuardReleaseQueue.splice(0, ws._scrollGuardReleaseQueue.length);
        for (var i = 0; i < pending.length; i += 1) pending[i]();
      });
    });
  }

  function captureMemdaScrollAnchor(messagesArea) {
    if (!messagesArea || !messagesArea.querySelectorAll || !messagesArea.getBoundingClientRect) return null;
    var areaRect = messagesArea.getBoundingClientRect();
    var selectors = [
      '[data-memda-history-identity]',
      '[data-memda-message-index]',
      '.memda-turn[data-memda-turn-index]'
    ];
    for (var s = 0; s < selectors.length; s++) {
      var nodes = messagesArea.querySelectorAll(selectors[s]);
      for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        if (!node || !node.getBoundingClientRect || !node.dataset) continue;
        var rect = node.getBoundingClientRect();
        if (rect.bottom <= areaRect.top || rect.top >= areaRect.bottom) continue;
        var anchor = {
          offsetTop: rect.top - areaRect.top
        };
        if (node.dataset.memdaHistoryIdentity) {
          anchor.type = 'identity';
          anchor.identity = String(node.dataset.memdaHistoryIdentity);
          return anchor;
        }
        if (node.dataset.memdaMessageIndex != null) {
          anchor.type = 'message';
          anchor.index = String(node.dataset.memdaMessageIndex);
          return anchor;
        }
        if (node.dataset.memdaTurnIndex != null) {
          anchor.type = 'turn';
          anchor.index = String(node.dataset.memdaTurnIndex);
          return anchor;
        }
      }
    }
    return null;
  }

  function captureMemdaRenderScroll(messagesArea, options) {
    options = options || {};
    if (!messagesArea) return null;
    var near = options.forceBottom ? true
      : (typeof options.wasNearBottom === 'boolean' ? options.wasNearBottom : isNearBottom(messagesArea));
    var captured = {
      near: near,
      top: messagesArea.scrollTop
    };
    if (!near) captured.anchor = captureMemdaScrollAnchor(messagesArea);
    return captured;
  }

  function captureMemdaSessionScroll(id, messagesArea) {
    var ws = getState(id);
    if (!ws || !messagesArea) return null;
    var remembered = captureMemdaRenderScroll(messagesArea);
    if (remembered) ws._sessionScroll = remembered;
    return remembered;
  }

  function captureActiveMemdaSessionScroll() {
    var id = state && state.activeTab;
    var session = id && state.sessions.get(id);
    if (!session || session.meta?.type !== 'memda') return null;
    return captureMemdaSessionScroll(id, document.getElementById('memda-messages-' + id));
  }

  function restoreMemdaScrollAnchor(messagesArea, anchor) {
    if (!messagesArea || !anchor || !anchor.type) return false;
    if (anchor.type === 'identity' ? !anchor.identity : anchor.index == null) return false;
    var target = null;
    if (anchor.type === 'identity' && anchor.identity) {
      var identityNodes = messagesArea.querySelectorAll('[data-memda-history-identity]');
      for (var i = 0; i < identityNodes.length; i++) {
        if (identityNodes[i].dataset.memdaHistoryIdentity === anchor.identity) {
          target = identityNodes[i];
          break;
        }
      }
    } else {
      var selector = anchor.type === 'message'
        ? '[data-memda-message-index="' + anchor.index + '"]'
        : '.memda-turn[data-memda-turn-index="' + anchor.index + '"]';
      target = messagesArea.querySelector(selector);
    }
    if (!target || !target.getBoundingClientRect || !messagesArea.getBoundingClientRect) return false;
    var areaRect = messagesArea.getBoundingClientRect();
    var targetRect = target.getBoundingClientRect();
    var nextTop = messagesArea.scrollTop + (targetRect.top - areaRect.top) - Number(anchor.offsetTop || 0);
    messagesArea.scrollTop = Math.max(0, Math.min(nextTop, Math.max(0, messagesArea.scrollHeight - messagesArea.clientHeight)));
    return true;
  }

  function restoreMemdaSessionScroll(messagesArea, remembered) {
    if (!messagesArea || !remembered || remembered.near) return false;
    if (!restoreMemdaScrollAnchor(messagesArea, remembered.anchor)) {
      messagesArea.scrollTop = Math.min(
        Number(remembered.top || 0),
        Math.max(0, messagesArea.scrollHeight - messagesArea.clientHeight)
      );
    }
    return true;
  }

  function guardMemdaHistoryScrollDuringRender(ws) {
    if (!ws) return;
    ws._suppressOlderHistoryScroll = true;
    ws._scrollGuardToken = Number(ws._scrollGuardToken || 0) + 1;
    var token = Number(ws._scrollGuardToken);
    // Failsafe: a guard whose render path exits without calling
    // releaseMemdaHistoryScrollGuard must not disable scroll-up pagination
    // forever. A stale timer is a no-op via the token check.
    clearTimeout(ws._scrollGuardFailsafeTimer);
    ws._scrollGuardFailsafeTimer = setTimeout(function() {
      if (ws && Number(ws._scrollGuardToken || 0) === token) {
        ws._suppressOlderHistoryScroll = false;
      }
    }, MEMDA_SCROLL_GUARD_MAX_HOLD_MS);
  }

  function releaseMemdaHistoryScrollGuard(ws, afterRelease) {
    if (!ws) return;
    var token = Number(ws._scrollGuardToken || 0);
    var released = false;
    var release = function() {
      if (released || !ws || Number(ws._scrollGuardToken || 0) !== token) return;
      released = true;
      ws._suppressOlderHistoryScroll = false;
      if (typeof afterRelease === 'function') afterRelease();
    };
    // Two frames lets render-driven programmatic scroll events flush before the
    // guard drops. rAF does not run while the page is hidden or the window is
    // occluded, so the timer keeps the release deterministic there.
    queueMemdaScrollGuardRelease(ws, release);
    setTimeout(release, MEMDA_SCROLL_GUARD_RELEASE_FALLBACK_MS);
  }

  function cancelFrame(handle) {
    if (!handle) return;
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle);
    else clearTimeout(handle);
  }

  function cancelMessageRender(ws) {
    if (!ws) return;
    ws.messageRenderEpoch = Number(ws.messageRenderEpoch || 0) + 1;
    cancelFrame(ws.messageRenderFrame);
    ws.messageRenderFrame = 0;
    ws.renderingMessages = false;
  }

  function finalizeMessageRender(id, ws, messagesArea, textarea, epoch) {
    if (!ws || Number(ws.messageRenderEpoch || 0) !== epoch) return;
    ws.messageRenderFrame = 0;
    ws.renderingMessages = false;
    ws.renderPending = false;
    if (messagesArea) {
      messagesArea.dataset.memdaRenderState = 'complete';
      messagesArea.setAttribute('aria-busy', 'false');
      permissionOutcomeOverlay().restore(id, ws, messagesArea);
      renderRecentActivityBoundary(id, ws, messagesArea);
      ensureMemdaPresentSentinel(messagesArea);
      // Re-derive the state-backed failure notice on every completed render.
      renderTerminalFailureNotice(id, messagesArea, ws._terminalFailureNotice || null);
    }
    syncPromptMessageDomIndices(id);
    updatePromptNav(id);
    renderWorkBar(id);
    renderQueuePreview(id);
    renderComposerAttachments(id);
    var outbox = promptOutbox();
    // listPending excludes 'acked-pending-echo' (it is no longer
    // awaiting delivery), but the ghost still needs to render as a normal sent prompt
    // until reconcileOutboxAgainstHistory proves the durable echo landed — use the full
    // list so it hydrates/renders, not just the still-in-flight subset.
    if (outbox) renderPromptOutboxEntries(id, outbox.list(id));
    if (textarea) syncComposerChrome(id, textarea);
    var editing = Number(ws.editingMessageIndex) >= 0;
    if (messagesArea && isMemdaSessionVisible(id)) {
      if (ws._scrollRestore) {
        // Lazy-loaded an OLDER history page (prepend): keep the viewport on the same content the
        // user was reading instead of yanking to the bottom. Older content was added above, so the
        // prior scrollTop shifts down by the height delta.
        var anchor = ws._scrollRestore;
        ws._scrollRestore = null;
        if (!restoreMemdaScrollAnchor(messagesArea, anchor.anchor)) {
          messagesArea.scrollTop = Math.max(0, (messagesArea.scrollHeight - anchor.prevHeight) + anchor.prevTop);
        }
      } else if (editing) scrollEditCardIntoView(messagesArea);
      else {
        var forceBottom = !!ws._forceScrollNextRender;
        var rs = ws._renderScroll;
        if (!forceBottom && rs && !rs.near) {
          // User had scrolled up before this full re-render — preserve the same
          // visible message/turn when possible. Raw scrollTop is only a fallback
          // because grouped live cards can be removed/inserted above the viewport.
          if (!restoreMemdaScrollAnchor(messagesArea, rs.anchor)) {
            messagesArea.scrollTop = Math.min(
              rs.top,
              Math.max(0, messagesArea.scrollHeight - messagesArea.clientHeight)
            );
          }
        } else {
          scrollToBottom(messagesArea, { force: true });
          if (!forceBottom) settleInitialIdleHistoryViewport(ws, messagesArea);
        }
      }
      ws._sessionScroll = captureMemdaRenderScroll(messagesArea);
    }
    ws._forceScrollNextRender = false;
    ws._renderScroll = null;
    syncMemdaJumpPresentControl(id, ws);
    releaseMemdaHistoryScrollGuard(ws, function() {
      fillMemdaHistoryViewport(id, ws, messagesArea);
    });
    // While editing a prompt, the edit textarea owns focus (set by
    // rerenderMemdaSessionPreservingComposer) — don't steal it to the composer.
    if (!editing) focusInput(id);
  }

  function memdaMessageText(msg) {
    if (!msg) return '';
    if (msg.content != null) return String(msg.content);
    if (msg.text != null) return String(msg.text);
    return '';
  }

  function isMemdaPromptMessage(msg) {
    return !!(msg && msg.role === 'user' && (typeof isOwnerPrompt !== 'function' || isOwnerPrompt({ role: 'user', text: memdaMessageText(msg) }))); // a CTM/peer delivery stored as a user row is not a prompt
  }

  function prependOwningPromptPreviewForRender(messages, ws) {
    if (!Array.isArray(messages) || !messages.length || !ws || ws._histHasOlder !== true) {
      return messages;
    }
    if (isMemdaPromptMessage(messages[0])) return messages;
    var firstHistoryIndex = Number(messages[0] && messages[0].historyIndex);
    if (!Number.isFinite(firstHistoryIndex)) return messages;
    var entries = Array.isArray(ws.promptEntries) ? ws.promptEntries : [];
    var owner = null;
    for (var i = 0; i < entries.length; i++) {
      var entryIndex = Number(entries[i] && entries[i].historyIndex);
      if (!Number.isFinite(entryIndex) || entryIndex >= firstHistoryIndex) continue;
      if (!owner || entryIndex > Number(owner.historyIndex)) owner = entries[i];
    }
    if (!owner || !owner.historyRowUuid || !String(owner.content || '').trim()) return messages;
    var preview = {
      id: owner.historyRowUuid,
      uuid: owner.historyRowUuid,
      historyRowUuid: owner.historyRowUuid,
      historyIndex: Number(owner.historyIndex),
      role: 'user',
      content: owner.content,
      timestamp: owner.timestamp || 0,
      historyPromptPreview: true,
      metadata: { historyPromptPreview: true },
    };
    return [preview].concat(messages);
  }

  // The turn identity a
  // RESPONSE row carries — never "whatever prompt happens to be positionally last".
  // Real data shapes (grep 'ownerMessageUuid'): completed/stopped-turn activity rows
  // stamp metadata.ownerMessageUuid directly; durable rows instead carry
  // parentUuid/displayParentUuid pointing at their immediate parent, which may itself
  // be another assistant row — walk that chain up to the nearest user prompt uuid, but
  // only when every hop resolves within the CURRENT message list (an unresolvable hop,
  // or a cycle, returns null rather than a wrong guess — callers fall back to
  // positional attach for that case, exactly like a legacy identity-less row).
  function turnIdentityOf(msg, messages) {
    if (!msg || typeof msg !== 'object') return null;
    var meta = msg.metadata && typeof msg.metadata === 'object' ? msg.metadata : {};
    if (meta.turnId) return String(meta.turnId);
    if (meta.ownerMessageUuid) return String(meta.ownerMessageUuid);
    var list = Array.isArray(messages) ? messages : null;
    if (!list || !list.length) return null;
    var current = msg;
    var seen = Object.create(null);
    var hops = 0;
    var maxHops = list.length + 1;
    while (current && hops++ < maxHops) {
      var parentUuid = current.displayParentUuid != null && current.displayParentUuid !== ''
        ? current.displayParentUuid
        : current.parentUuid;
      if (parentUuid == null || parentUuid === '') return null;
      parentUuid = String(parentUuid);
      if (seen[parentUuid]) return null;
      seen[parentUuid] = true;
      var parent = null;
      for (var pi = 0; pi < list.length; pi++) {
        if (list[pi] && String(list[pi].uuid || '') === parentUuid) { parent = list[pi]; break; }
      }
      if (!parent) return null;
      if (isMemdaPromptMessage(parent)) return parentUuid;
      current = parent;
    }
    return null;
  }

  function groupMemdaMessagesIntoTurns(messages) {
    var turns = [];
    var current = null;
    var setup = null;
    var promptIndex = 0;
    // hydratePromptOutboxEntries (~:14289) re-inserts a clientOutboxGhost bubble
    // for every still-pending outbox entry on EVERY render. Once the durable echo/history
    // row for that same prompt lands (same uuid), the ghost becomes a pure re-render
    // artifact, not a second message — but this function used to push a promptTurn for
    // every isMemdaPromptMessage row unconditionally, so the ghost got its own turn card
    // with zero responses ("No response yet"), sitting beside the durable turn that
    // carries the real replies. Precompute which ghost uuids already have a durable
    // (non-ghost) prompt row elsewhere in the list and drop those ghosts entirely before
    // grouping, rather than rendering them as a lightweight pending row attached to the
    // sibling turn: identity match is exact (uuid equality) so it can't misfire on
    // unrelated prompts, and dropping is strictly simpler than threading a "pending
    // sub-row" concept through every turn renderer for a bubble that is, by definition,
    // already satisfied. A genuinely-unsent prompt (no durable twin yet) has no entry in
    // durablePromptUuids and falls through unchanged to the normal ghost-turn path below,
    // so it keeps rendering with its pending state.
    var durablePromptUuids = null;
    if (CTM_CONV_TAIL_TRUTH_CLIENT) {
      durablePromptUuids = Object.create(null);
      for (var d = 0; d < messages.length; d++) {
        var dm = messages[d];
        if (dm && dm.clientOutboxGhost !== true && dm.uuid && isMemdaPromptMessage(dm)) {
          durablePromptUuids[String(dm.uuid)] = true;
        }
      }
    }
    function isGhostDropped(msg) {
      return !!(durablePromptUuids && msg && msg.clientOutboxGhost === true && msg.uuid
        && durablePromptUuids[String(msg.uuid)]);
    }
    // pre-index every (non-dropped) prompt by uuid so a response's identity can
    // resolve to its real owning turn regardless of array position — the kill switch
    // (flag OFF) leaves promptTurnByUuid null, which collapses every lookup below to the
    // positional-only behavior.
    var identityPairingEnabled = ctmConvOrderAuthorityClientEnabled();
    var promptTurnByUuid = null;
    if (identityPairingEnabled) {
      promptTurnByUuid = Object.create(null);
      for (var p = 0; p < messages.length; p++) {
        var pm = messages[p];
        if (isGhostDropped(pm) || !isMemdaPromptMessage(pm) || !pm.uuid) continue;
        promptTurnByUuid[String(pm.uuid)] = {
          kind: 'prompt', prompt: { message: pm, messageIndex: p }, responses: [], promptIndex: -1
        };
        // Rows that name the prompt by its stored turn id attach to the same turn.
        if (pm.durableTurnId) promptTurnByUuid[String(pm.durableTurnId)] = promptTurnByUuid[String(pm.uuid)];
      }
    }
    for (var i = 0; i < messages.length; i++) {
      if (isGhostDropped(messages[i])) continue;
      var item = { message: messages[i], messageIndex: i };
      if (isMemdaPromptMessage(messages[i])) {
        var promptTurn = (promptTurnByUuid && messages[i].uuid && promptTurnByUuid[String(messages[i].uuid)])
          || { kind: 'prompt', prompt: item, responses: [], promptIndex: -1 };
        promptTurn.promptIndex = promptIndex++;
        turns.push(promptTurn);
        if (messages[i].clientOutboxGhost !== true) current = promptTurn;
      } else {
        var targetTurn = null;
        if (identityPairingEnabled) {
          var identity = turnIdentityOf(messages[i], messages);
          if (identity && promptTurnByUuid[identity]) targetTurn = promptTurnByUuid[identity];
        }
        // skip positional fallback only when ONLY historyRowUuid makes the row durable
        // (weak/unpositioned) — real orderKey/historyIndex (gap-repair pages: no turnId, but a real position) is still trustworthy positionally.
        var weakDurableOnly = sessionRuntimeHelpers().isDurableTranscriptRow(messages[i])
            && durableTranscriptOrderKeyOf(messages[i]) == null && !Number.isFinite(Number(messages[i].historyIndex));
        if (!targetTurn && (!identityPairingEnabled || !current || Number.isFinite(Number(messages[i]._liveArrivalSeq)) || !weakDurableOnly)) targetTurn = current;
        if (targetTurn) targetTurn.responses.push(item);
        else if (current) turns.push({ kind: 'unattributed', prompt: null, responses: [item], promptIndex: -1 });
        else {
          if (!setup) {
            setup = { kind: 'setup', prompt: null, responses: [], promptIndex: -1 };
            turns.push(setup);
          }
          setup.responses.push(item);
        }
      }
    }
    for (var t = turns.length - 1; t >= 0; t--) {
      if (turns[t].prompt && turns[t].prompt.message.clientOutboxGhost !== true) {
        turns[t].isLatestPrompt = true;
        break;
      }
    }
    return turns;
  }

  function promptOutboxTimestamp(message) {
    var value = message && (message.timestamp || message.createdAt || message.created_at);
    var numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    var parsed = Date.parse(String(value || ''));
    return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
  }

  // ghost placement is
  // upsert-by-uuid, not timestamp bisection. If a row with the ghost's uuid already exists
  // (the durable twin, or the ghost itself on a re-render) the twin KEEPS its position and
  // nothing is inserted; otherwise the ghost appends at the tail with a live stamp — a
  // pending ghost is by definition newer than all durable content. The timestamp binary
  // search survives only behind the kill switch (OFF = behavior).
  function insertOutboxGhostOrdered(messages, ghost) {
    var target = Array.isArray(messages) ? messages : [];
    if (ctmConvOrderAuthorityClientEnabled()) {
      var uuid = ghost && ghost.uuid ? String(ghost.uuid) : '';
      if (uuid) {
        for (var i = 0; i < target.length; i++) {
          if (target[i] && target[i].uuid && String(target[i].uuid) === uuid) return target;
        }
      }
      stampLiveTranscriptRow(null, ghost);
      target.push(ghost);
      return target;
    }
    var ghostTime = promptOutboxTimestamp(ghost);
    var low = 0;
    var high = target.length;
    while (low < high) {
      var mid = low + Math.floor((high - low) / 2);
      if (promptOutboxTimestamp(target[mid]) <= ghostTime) low = mid + 1;
      else high = mid;
    }
    target.splice(low, 0, ghost);
    return target;
  }

  function projectedMessageKey(msg, index) {
    if (!msg) return 'idx:' + index;
    if (msg.id) return 'id:' + msg.id;
    if (msg.message_id) return 'id:' + msg.message_id;
    if (msg.messageId) return 'id:' + msg.messageId;
    if (msg.uuid) return 'uuid:' + msg.uuid;
    var timestamp = msg.timestamp || msg.created_at || msg.createdAt || '';
    if (timestamp) return 'ts:' + (msg.role || '') + ':' + timestamp + ':' + index;
    return 'idx:' + index;
  }

  function addProjectedLookup(lookup, key, item) {
    if (!key || lookup[key]) return;
    lookup[key] = item;
  }

  function projectedLookupForMessages(messages) {
    var lookup = {};
    for (var i = 0; i < messages.length; i++) {
      var msg = messages[i] || {};
      var item = { message: msg, messageIndex: i };
      addProjectedLookup(lookup, projectedMessageKey(msg, i), item);
      if (msg.id) addProjectedLookup(lookup, 'id:' + msg.id, item);
      if (msg.uuid) addProjectedLookup(lookup, 'uuid:' + msg.uuid, item);
    }
    return lookup;
  }

  function hydrateProjectedTurnItem(ref, lookup, messages) {
    if (!ref || typeof ref !== 'object') return null;
    var item = null;
    if (ref.messageKey && lookup[ref.messageKey]) item = lookup[ref.messageKey];
    if (!item && ref.id && lookup['id:' + ref.id]) item = lookup['id:' + ref.id];
    if (!item && ref.uuid && lookup['uuid:' + ref.uuid]) item = lookup['uuid:' + ref.uuid];
    if (!item && Number.isFinite(Number(ref.messageIndex))) {
      var index = Number(ref.messageIndex);
      var candidate = messages[index];
      if (candidate && (!ref.role || candidate.role === ref.role)) item = { message: candidate, messageIndex: index };
    }
    if (!item) return null;
    return {
      message: item.message,
      messageIndex: item.messageIndex,
      projected: ref,
      parts: ref.parts || null
    };
  }

  function hydrateProjectedMemdaTurns(projectedTurns, messages) {
    if (!Array.isArray(projectedTurns) || !projectedTurns.length || !Array.isArray(messages)) return null;
    var lookup = projectedLookupForMessages(messages);
    var turns = [];
    for (var i = 0; i < projectedTurns.length; i++) {
      var projected = projectedTurns[i] || {};
      var prompt = projected.prompt ? hydrateProjectedTurnItem(projected.prompt, lookup, messages) : null;
      var responses = [];
      var projectedResponses = Array.isArray(projected.responses) ? projected.responses : [];
      for (var r = 0; r < projectedResponses.length; r++) {
        var response = hydrateProjectedTurnItem(projectedResponses[r], lookup, messages);
        if (response) responses.push(response);
      }
      if (!prompt && !responses.length) continue;
      turns.push({
        kind: projected.kind || (prompt ? 'prompt' : 'setup'),
        prompt: prompt,
        responses: responses,
        promptIndex: Number.isFinite(Number(projected.promptIndex)) ? Number(projected.promptIndex) : turns.length,
        projection: projected
      });
    }
    for (var t = turns.length - 1; t >= 0; t--) {
      if (turns[t].prompt) {
        turns[t].isLatestPrompt = true;
        break;
      }
    }
    return turns.length ? turns : null;
  }

  function messageWithProjectedResponseParts(item) {
    if (!item || !item.message || (!item.parts && !item.projected)) return item && item.message;
    var msg = item.message;
    var copy = Object.assign({}, msg);
    copy.metadata = Object.assign({}, msg.metadata || {});
    if (item.parts) copy.metadata.memdaResponseParts = item.parts;
    if (item.projected && item.projected.summaryMissingReason) {
      copy.metadata.summaryMissingReason = item.projected.summaryMissingReason;
    }
    return copy;
  }

  function uniqueTurnStepCount(responses) {
    var seen = Object.create(null);
    var count = 0;
    for (var i = 0; i < responses.length; i++) {
      var calls = renderableToolCalls(((responses[i].message || {}).toolCalls) || []);
      for (var j = 0; j < calls.length; j++) {
        var id = calls[j].toolCallId || calls[j].id;
        if (!id) { count += 1; continue; }
        if (!seen[id]) { seen[id] = true; count += 1; }
      }
    }
    return count;
  }

  // Header parity with the body (renderMemdaTurn) -- resolve by turnId (sessionRuntimeHelpers().turnTerminalOf), say "No response recorded" like the body, not "No response yet".
  function turnEmptyResponseLabel(turn, ws) {
    var presentation = terminalPresentation(sessionRuntimeHelpers().turnTerminalOf(turn, ws && ws.messages));
    return presentation ? turnTerminalSummaryLabel(presentation) : ((turn && turn.isLatestPrompt && ws && ws.isGenerating) ? 'Waiting…' : 'No response recorded');
  }

  function turnResponseSummary(turn, sessionId, ws) {
    var responses = (turn && turn.responses) || [];
    if (!turn || turn.kind === 'setup') {
      return responses.length + (responses.length === 1 ? ' session item' : ' session items');
    }
    if (!responses.length) {
      return turnEmptyResponseLabel(turn, ws);
    }
    var answers = 0;
    var notes = 0;
    var steps = uniqueTurnStepCount(responses);
    var approvals = 0;
    var errors = 0;
    var visibleResponses = responses.length;
    for (var i = 0; i < responses.length; i++) {
      var msg = responses[i].message || {}; var _kr = sessionRuntimeHelpers().v2KindRenderer(msg); if (_kr === 'turn-reasoning' || _kr === 'turn-terminal') { visibleResponses -= 1; continue; } // turn-owned kinds are neither answers, notes, nor visible responses
      var permission = msg.metadata && msg.metadata.permission;
      var livePermissionOwnedByWork = permission
        && permissionManagedInWorkBar(sessionId, permission.permId);
      if (livePermissionOwnedByWork) visibleResponses -= 1;
      if (!permission && msg.role === 'assistant' && memdaMessageText(msg).trim()) {
        if (msg.metadata && msg.metadata.partial) notes += 1;
        else answers += 1;
      }
      if (permission && !livePermissionOwnedByWork) approvals += 1;
      if (msg.runtimeDiagnostic || (msg.metadata && msg.metadata.error)) errors += 1;
    }
    var parts = [];
    if (answers) parts.push(answers + (answers === 1 ? ' answer' : ' answers'));
    if (steps) parts.push(steps + (steps === 1 ? ' step' : ' steps'));
    if (notes) parts.push(notes + (notes === 1 ? ' note' : ' notes'));
    if (approvals) parts.push(approvals + (approvals === 1 ? ' approval' : ' approvals'));
    if (errors) parts.push(errors + (errors === 1 ? ' issue' : ' issues'));
    if (parts.length) return parts.join(' · ');
    if (visibleResponses > 0) return visibleResponses + (visibleResponses === 1 ? ' response' : ' responses');
    return turnEmptyResponseLabel(turn, ws);
  }

  function partialNarrationPresentation(msg) {
    var text = memdaMessageText(msg);
    var renderer = window.MR;
    var classification = renderer && typeof renderer.classifyMessage === 'function'
      ? renderer.classifyMessage({ role: 'assistant', text: text, metadata: msg.metadata || {} }, text, false)
      : 'normal';
    return { text: text, compact: classification === 'self-thought', classification: classification };
  }

  function activityRenderDedupEnabled() {
    return window.CTM_MEMDA_ACTIVITY_RENDER_DEDUP !== false;
  }

  function dedupeActivityToolCalls(calls) {
    var result = [];
    var byId = Object.create(null);
    (Array.isArray(calls) ? calls : []).forEach(function(call) {
      var id = String(call && call.id || '');
      if (!id) { result.push(call); return; }
      if (byId[id] == null) { byId[id] = result.length; result.push(call); return; }
      result[byId[id]] = Object.assign({}, result[byId[id]], call);
    });
    return result;
  }

  function repairMemdaTurnResponsesForRender(responses) {
    if (!activityRenderDedupEnabled()) return Array.isArray(responses) ? responses : [];
    var rows = (Array.isArray(responses) ? responses : []).map(function(item) {
      return Object.assign({}, item, { message: Object.assign({}, item.message, {
        metadata: Object.assign({}, item.message && item.message.metadata)
      }) });
    });
    var hasFlatNarration = rows.some(function(item) {
      return item.message && item.message.metadata && item.message.metadata.source === 'memda-text-part';
    });
    if (hasFlatNarration) {
      rows.forEach(function(item) {
        var msg = item.message || {};
        var segments = msg.metadata && msg.metadata.turnSegments;
        if (Array.isArray(segments)) {
          msg.metadata.turnSegments = segments.filter(function(segment) { return segment && segment.kind !== 'narration'; });
        }
        if (msg.role === 'assistant') msg.metadata.suppressFinalNarration = true;
      });
    }
    var repaired = [];
    rows.forEach(function(item) {
      var previous = repaired[repaired.length - 1];
      var current = item.message || {};
      var prior = previous && previous.message || {};
      var currentSegments = current.metadata && current.metadata.turnSegments;
      var priorSegments = prior.metadata && prior.metadata.turnSegments;
      if (previous && prior.liveActivity && current.liveActivity && current.completed
          && (!Array.isArray(currentSegments) || currentSegments.length === 0)
          && Array.isArray(priorSegments) && priorSegments.length > 0) {
        prior.toolCalls = dedupeActivityToolCalls((prior.toolCalls || []).concat(current.toolCalls || []));
        return;
      }
      repaired.push(item);
    });
    return repaired;
  }

  // Live segments mirror on ws._currentAssistant.segments — same shape the server
  // fold persists in metadata.turnSegments, coalesced by producer section so
  // delta-granular providers don't produce one block per delta.
  //
  // A
  // narration/reasoning segment could grow
  // unbounded across many deltas while every refresh re-ran
  // marked.parse+DOMPurify on the WHOLE accumulated text (renderMarkdownMessageBody,
  // via appendSegmentedActivityItems) — O(n^2) work on the main thread. Once a
  // segment's rendered text has been clamped, further deltas for the same segment
  // stop growing/re-clamping it — the render path never sees more than the cap.
  function appendLiveTurnSegment(assistant, segment) {
    if (!assistant) return;
    if (!Array.isArray(assistant.segments)) assistant.segments = [];
    var list = assistant.segments;
    var last = list[list.length - 1];
    if (last && segment.text != null && last.kind === segment.kind
        && last.messageId && segment.messageId && last.messageId === segment.messageId
        && String(last.sectionId || '') === String(segment.sectionId || '')
        && String(last.visibility || last.providerVisibility || 'unknown')
          === String(segment.visibility || segment.providerVisibility || 'unknown')) {
      if (last._streamClamped) return;
      var combined = String(last.text || '') + String(segment.text);
      var clampEnabled = window.CTM_STREAM_PART_CLAMP !== false && window.StreamGuards
        && typeof window.StreamGuards.clampStreamPart === 'function';
      var clamp = clampEnabled
        ? window.StreamGuards.clampStreamPart(combined)
        : { text: combined, clamped: false, originalBytes: combined.length };
      last.text = clamp.text;
      if (clamp.clamped) last._streamClamped = true;
      return;
    }
    if (list.length >= 400) return;
    list.push(segment);
  }

  function appendLiveNarrationDelta(assistant, segment) {
    if (!assistant || !segment) return null;
    var delta = String(segment.text == null ? '' : segment.text);
    if (!delta.length) return assistant.liveNarration || null;
    var messageId = String(segment.messageId || '');
    if (!Array.isArray(assistant.liveNarrations)) assistant.liveNarrations = [];
    var current = null;
    if (messageId) {
      current = assistant.liveNarrations.find(function(item) { return item.messageId === messageId; }) || null;
    } else {
      current = assistant.liveNarrations[assistant.liveNarrations.length - 1] || null;
    }
    if (!current) {
      current = { messageId: messageId, text: '', timestamp: segment.timestamp || Date.now(), droppedChars: 0 };
      assistant.liveNarrations.push(current);
    }
    assistant.liveNarration = current;
    var combined = String(current.text || '') + delta;
    var clampEnabled = window.CTM_STREAM_PART_CLAMP !== false && window.StreamGuards
      && typeof window.StreamGuards.clampStreamPart === 'function';
    var clamp = clampEnabled ? window.StreamGuards.clampStreamPart(combined)
      : { text: combined, clamped: false };
    current.text = clamp.text;
    if (clamp.clamped) current.droppedChars = Math.max(current.droppedChars || 0, combined.length - current.text.length);
    return current;
  }

  function reconcileLiveNarration(assistant, durableRows) {
    if (!assistant) return false;
    var liveRows = Array.isArray(assistant.liveNarrations)
      ? assistant.liveNarrations
      : (assistant.liveNarration ? [assistant.liveNarration] : []);
    var durable = (Array.isArray(durableRows) ? durableRows : []).filter(function(row) {
      return row && row.metadata && row.metadata.source === 'memda-text-part';
    });
    var matched = false;
    assistant.liveNarrations = liveRows.filter(function(live) {
      var found = durable.some(function(row) {
        var durableId = String(row.metadata.messageId || '');
        if (live.messageId && durableId) return live.messageId === durableId;
        var durableText = String(row.content || '');
        var liveText = String(live.text || '');
        return liveText.startsWith(durableText) || durableText.startsWith(liveText);
      });
      if (found) matched = true;
      return !found;
    });
    assistant.liveNarration = assistant.liveNarrations[assistant.liveNarrations.length - 1] || null;
    return matched;
  }

  function liveTurnSegments(assistant) {
    var segments = assistant && Array.isArray(assistant.segments) ? assistant.segments : null;
    return segments && segments.length ? cloneJsonSafe(segments, []) : null;
  }

  function liveSegmentsHaveText(segments) {
    return !!(segments && segments.some(function(segment) {
      return segment && (((segment.kind === 'narration' || segment.kind === 'reasoning') && String(segment.text || '').trim())
        || ((segment.kind === 'reasoning' || segment.kind === 'reasoning_state') && reasoningStateCopy(segment)));
    }));
  }

  function normalizeReasoningUiState(value, fallback) {
    value = value && typeof value === 'object' ? value : {};
    fallback = fallback && typeof fallback === 'object' ? fallback : {};
    var availabilityValues = ['unknown', 'enabled', 'disabled', 'unsupported'];
    var visibilityValues = ['unknown', 'summary', 'raw', 'redacted', 'omitted'];
    var sourceValues = ['request_policy', 'provider', 'legacy', 'replay', 'history', 'codec'];
    var legacyStatus = String(value.status || '').toLowerCase();
    var availability = String(value.availability || fallback.availability || '').toLowerCase();
    var visibility = String(value.visibility || value.providerVisibility || fallback.visibility || '').toLowerCase();
    if (availabilityValues.indexOf(availability) < 0) {
      availability = legacyStatus === 'disabled' ? 'disabled'
        : (legacyStatus === 'unsupported' || legacyStatus === 'not_applicable' ? 'unsupported'
          : (legacyStatus === 'requested' ? 'enabled' : 'unknown'));
    }
    if (visibilityValues.indexOf(visibility) < 0) {
      visibility = legacyStatus === 'redacted' ? 'redacted'
        : (legacyStatus === 'omitted' ? 'omitted' : 'unknown');
    }
    var source = String(value.source || fallback.source || '').toLowerCase();
    if (sourceValues.indexOf(source) < 0) source = value.availability || value.visibility ? 'provider' : 'legacy';
    return {
      availability: availability,
      visibility: visibility,
      effort: value.effort == null ? (fallback.effort == null ? null : fallback.effort) : value.effort,
      source: source,
      evidence: String(value.evidence || fallback.evidence || '') || null,
      reason: String(value.reason || value.omittedReason || value.omitted_reason || fallback.reason || '') || null,
      messageId: String(value.messageId || value.message_id || fallback.messageId || '') || null,
      sectionId: String(value.sectionId || value.section_id || fallback.sectionId || '') || null,
    };
  }

  function reduceReasoningState(current, event) {
    var prior = normalizeReasoningUiState(current);
    if (!event || (event.type !== 'reasoning_state' && event.type !== 'reasoning_delta')) return prior;
    var data = event.data && typeof event.data === 'object' ? event.data : {};
    if (event.type === 'reasoning_state') {
      return normalizeReasoningUiState(Object.assign({}, event, data), prior);
    }
    var visibility = String(data.visibility || event.visibility || event.providerVisibility || '').toLowerCase();
    if (visibility !== 'summary' && visibility !== 'raw') visibility = 'unknown';
    return normalizeReasoningUiState({
      availability: prior.availability === 'unknown' ? 'enabled' : prior.availability,
      visibility: visibility,
      effort: prior.effort,
      source: visibility === 'unknown' ? 'legacy' : 'provider',
      messageId: data.messageId || event.messageId || prior.messageId,
      sectionId: data.sectionId || event.sectionId || prior.sectionId,
    }, prior);
  }

  function reasoningStatePresentation(reasoning, timestamp) {
    reasoning = normalizeReasoningUiState(reasoning);
    if (isReplayOnlyOmittedReasoning(reasoning)) return null;
    if (reasoning.visibility === 'redacted') return {
      state: 'reasoning_unavailable', label: 'Reasoning was redacted by the provider', reasoning: reasoning, timestamp: timestamp,
    };
    if (reasoning.visibility === 'omitted') return {
      state: 'reasoning_unavailable', label: 'No reasoning output was provided for this model step', reasoning: reasoning, timestamp: timestamp,
    };
    if (reasoning.availability === 'disabled') return {
      state: 'reasoning_disabled', label: 'Reasoning is off for this session', reasoning: reasoning, timestamp: timestamp,
    };
    if (reasoning.availability === 'unsupported') return {
      state: 'reasoning_unavailable', label: 'This model does not expose reasoning', reasoning: reasoning, timestamp: timestamp,
    };
    return null;
  }

  function reasoningSegmentLabel(segment, live) {
    var visibility = String(segment && (segment.visibility || segment.providerVisibility) || 'unknown');
    var label = visibility === 'summary' ? 'Reasoning summary'
      : (visibility === 'raw' ? 'Model reasoning' : 'Reasoning');
    return live ? label + ' · Live' : label;
  }

  function reasoningStateCopy(segment) {
    if (isReplayOnlyOmittedReasoning(segment)) return '';
    var visibility = String(segment && segment.visibility || 'unknown');
    var availability = String(segment && segment.availability || 'unknown');
    if (visibility === 'redacted') return 'Reasoning was redacted by the provider';
    if (visibility === 'omitted') return 'No reasoning output was provided for this model step';
    if (availability === 'disabled') return 'Reasoning is off for this session';
    if (availability === 'unsupported') return 'This model does not expose reasoning';
    return '';
  }

  function isReplayOnlyOmittedReasoning(reasoning) {
    if (!reasoning || String(reasoning.visibility || reasoning.providerVisibility || '') !== 'omitted') return false;
    var source = String(reasoning.source || '').toLowerCase();
    var evidence = String(reasoning.evidence || '').toLowerCase();
    var reason = String(reasoning.reason || reasoning.omittedReason || reasoning.omitted_reason || '').toLowerCase();
    if (source === 'provider' && evidence === 'model_step_finished') return false;
    return source === 'replay' || source === 'history' || source === 'codec'
      || evidence === 'codec_only' || evidence === 'history_replay' || evidence === 'replay_diagnostic'
      || /(?:^|_)(?:replay|history|codec)(?:_|$)/.test(reason);
  }

  function reasoningVisibilitySignature(segments) {
    return (Array.isArray(segments) ? segments : []).filter(function(segment) {
      return segment && (segment.kind === 'reasoning' || segment.kind === 'reasoning_state');
    }).map(function(segment) {
      return [
        segment.kind,
        String(segment.availability || 'unknown'),
        String(segment.visibility || segment.providerVisibility || 'unknown'),
      ].join(':');
    });
  }

  function rememberReasoningParityExpectation(ws, activity, assistantUuid) {
    if (!ws || !activity) return;
    var signature = reasoningVisibilitySignature(activity.metadata && activity.metadata.turnSegments);
    if (!signature.length) return;
    if (ws._reasoningParityRetryTimer) {
      clearTimeout(ws._reasoningParityRetryTimer);
      ws._reasoningParityRetryTimer = null;
    }
    ws._reasoningParityExpectation = {
      assistantUuid: String(assistantUuid || ''),
      signature: signature,
      activity: cloneJsonSafe(activity, null),
      recordedAt: Date.now(),
    };
    ws._reasoningParityRetryAttempt = 0;
  }

  function reasoningParityTarget(expected, messages) {
    var list = Array.isArray(messages) ? messages : [];
    var assistantIndex = -1;
    if (expected.assistantUuid) {
      for (var i = list.length - 1; i >= 0; i--) {
        if (String(list[i] && (list[i].uuid || list[i].id) || '') === expected.assistantUuid) {
          assistantIndex = i;
          break;
        }
      }
    } else {
      for (var j = list.length - 1; j >= 0; j--) {
        if (list[j] && list[j].role === 'assistant') {
          assistantIndex = j;
          break;
        }
      }
    }
    if (assistantIndex < 0) return null;
    var activity = null;
    var activityIndex = -1;
    for (var k = assistantIndex - 1; k >= 0; k--) {
      if (list[k] && list[k].role === 'user') break;
      if (isCompletedTurnActivityMessage(list[k])) {
        activity = list[k];
        activityIndex = k;
        break;
      }
    }
    return { list: list, assistantIndex: assistantIndex, activity: activity, activityIndex: activityIndex };
  }

  function clearReasoningParityExpectation(ws) {
    if (!ws) return;
    if (ws._reasoningParityRetryTimer) clearTimeout(ws._reasoningParityRetryTimer);
    ws._reasoningParityRetryTimer = null;
    ws._reasoningParityRetryAttempt = 0;
    ws._reasoningParityExpectation = null;
  }

  function compareReasoningParity(id, ws, messages) {
    var expected = ws && ws._reasoningParityExpectation;
    if (!expected || !Array.isArray(expected.signature) || !expected.signature.length) return null;
    var target = reasoningParityTarget(expected, messages);
    if (!target) return null;
    var activity = target.activity;
    var actual = reasoningVisibilitySignature(activity && activity.metadata && activity.metadata.turnSegments);
    var matches = expected.signature.length === actual.length
      && expected.signature.every(function(value, index) { return value === actual[index]; });
    ws._reasoningParityChecks = Number(ws._reasoningParityChecks || 0) + 1;
    if (!matches) {
      var observed = actual.join(',').slice(0, 120);
      if (expected.lastObserved !== observed) {
        expected.lastObserved = observed;
        ws._reasoningParityMismatchCount = Number(ws._reasoningParityMismatchCount || 0) + 1;
        if (typeof send === 'function') send({
          type: 'client-diag',
          id: id,
          event: 'reasoning-parity',
          details: {
            expected: expected.signature.join(',').slice(0, 120),
            actual: observed,
            expectedCount: expected.signature.length,
            actualCount: actual.length,
          },
        });
      }
      return false;
    }
    clearReasoningParityExpectation(ws);
    return true;
  }

  function reasoningSegmentIdentity(segment) {
    return [
      String(segment && segment.kind || ''),
      String(segment && segment.messageId || ''),
      String(segment && segment.sectionId || ''),
      String(segment && (segment.visibility || segment.providerVisibility) || 'unknown'),
      String(segment && segment.availability || 'unknown'),
    ].join(':');
  }

  function preserveReasoningParityExpectation(ws, messages) {
    var expected = ws && ws._reasoningParityExpectation;
    if (!expected || !expected.activity) return Array.isArray(messages) ? messages : [];
    var target = reasoningParityTarget(expected, messages);
    if (!target) return target ? target.list : (Array.isArray(messages) ? messages : []);
    var list = target.list.slice();
    if (!target.activity) {
      list.splice(target.assistantIndex, 0, cloneJsonSafe(expected.activity, expected.activity));
      return list;
    }
    var expectedSegments = ((expected.activity.metadata || {}).turnSegments || []).filter(function(segment) {
      return segment && (segment.kind === 'reasoning' || segment.kind === 'reasoning_state');
    });
    if (!expectedSegments.length) return list;
    var activity = Object.assign({}, target.activity);
    activity.metadata = Object.assign({}, target.activity.metadata || {});
    var segments = cloneJsonSafe(activity.metadata.turnSegments || [], []);
    var identities = Object.create(null);
    segments.forEach(function(segment) { identities[reasoningSegmentIdentity(segment)] = true; });
    expectedSegments.forEach(function(segment) {
      var identity = reasoningSegmentIdentity(segment);
      if (!identities[identity]) {
        segments.push(cloneJsonSafe(segment, segment));
        identities[identity] = true;
      }
    });
    activity.metadata.turnSegments = segments;
    activity.metadata.reasoningParityPending = true;
    list[target.activityIndex] = activity;
    return list;
  }

  function scheduleReasoningParityReconcile(id, ws) {
    if (!ws || !ws._reasoningParityExpectation || ws._reasoningParityRetryTimer) return;
    var attempt = Math.max(0, Number(ws._reasoningParityRetryAttempt) || 0);
    if (attempt >= 6) return;
    var delay = Math.min(4000, 250 * Math.pow(2, attempt));
    ws._reasoningParityRetryAttempt = attempt + 1;
    ws._reasoningParityRetryTimer = setTimeout(function() {
      ws._reasoningParityRetryTimer = null;
      if (!ws._reasoningParityExpectation) return;
      requestHistory(id, 'reasoning-parity-reconcile', { force: true });
    }, delay);
  }

  function openLiveActivityMessage(assistant, timestamp) {
    if (!assistant) return null;
    var toolCalls = Array.isArray(assistant.toolCalls) ? cloneJsonSafe(assistant.toolCalls, []) : [];
    var segments = liveTurnSegments(assistant);
    if (!renderableToolCalls(toolCalls).length && !liveSegmentsHaveText(segments) && !assistant.turnState) return null;
    return {
      role: 'system',
      content: 'Memda is working on this prompt.',
      timestamp: timestamp || Date.now(),
      toolCalls: toolCalls,
      liveActivity: true,
      agentLabel: 'Memda',
      metadata: {
        source: 'memda-open-turn-activity',
        turnSegments: segments || undefined,
        turnState: assistant.turnState || undefined
      }
    };
  }

  function appendOpenTurnActivityForRender(messages, ws) {
    if (!ws || !ws.isGenerating || !hasOpenUserTurn(ws)) return messages;
    var openActivity = openLiveActivityMessage(ws._currentAssistant, Date.now());
    if (!openActivity) return messages;
    var out = Array.isArray(messages) ? messages.slice() : [];
    if (out.length && isOpenTurnActivityMessage(out[out.length - 1])) out.pop();
    out.push(openActivity);
    return out;
  }

  function updateLatestTurnResponseSummaryForLiveActivity(id, ws) {
    var area = document.getElementById('memda-messages-' + id);
    if (!area || !ws) return;
    var turn = area.querySelector('.memda-turn.latest-prompt-turn') || area.querySelector('.memda-turn:last-of-type');
    if (!turn) return;
    var meta = turn.querySelector('.memda-turn-response-meta');
    if (!meta) return;
    var openActivity = openLiveActivityMessage(ws._currentAssistant, Date.now());
    if (openActivity) {
      meta.textContent = turnResponseSummary({
        kind: 'prompt',
        prompt: {},
        responses: [{ message: openActivity, messageIndex: -1 }]
      }, undefined, ws);
    } else {
      // no live activity object left (the turn already closed) — re-derive the same
      // turn grouping renderMemdaTurn used so a failed/stopped turn's own terminal record still
      // wins over the bare default, out-of-band from a live-activity event.
      var latestTurns = groupMemdaMessagesIntoTurns(Array.isArray(ws.messages) ? ws.messages : []);
      var latestTurn = null;
      for (var lt = latestTurns.length - 1; lt >= 0; lt--) {
        if (latestTurns[lt].isLatestPrompt) { latestTurn = latestTurns[lt]; break; }
      }
      meta.textContent = latestTurn ? turnEmptyResponseLabel(latestTurn, ws) : 'No response recorded';
    }
  }

  // ---------- per-prompt collapse ----------
  // A prompt's stable identity: durable historyIndex once the row is persisted
  // (survives message-index churn from paging/backfill), else the live
  // message uuid, else a positional fallback. resolvePromptCollapse() below
  // migrates a live-key manual choice onto the durable key the first render
  // after historyIndex becomes available, so a reload never loses it.
  function promptCollapseKeyCandidates(msg, messageIndex) {
    var keys = [];
    // A stale collapse choice must bind to
    // the SAME prompt across positional churn — historyIndex is not stable enough on its
    // own (a page repair/backfill can renumber it), so prefer the uuid, which never
    // changes for a given prompt. Kill switch OFF keeps the precedence exactly
    // (h before u) — this only reorders which candidate is checked/written FIRST, it does
    // not migrate any already-stored key.
    if (ctmConvOrderAuthorityClientEnabled() && msg && msg.uuid) keys.push('u' + msg.uuid);
    if (msg && Number.isFinite(Number(msg.historyIndex))) keys.push('h' + Number(msg.historyIndex));
    if (!ctmConvOrderAuthorityClientEnabled() && msg && msg.uuid) keys.push('u' + msg.uuid);
    keys.push('i' + (Number.isFinite(Number(messageIndex)) ? Number(messageIndex) : 0));
    return keys;
  }

  function promptCollapseStorageKey(sessionId, promptKey) {
    return 'memda:collapse:' + sessionId + ':' + promptKey;
  }

  function loadPromptCollapseValue(sessionId, promptKey) {
    try {
      if (typeof localStorage === 'undefined' || !sessionId || !promptKey) return null;
      var raw = localStorage.getItem(promptCollapseStorageKey(sessionId, promptKey));
      return (raw === 'open' || raw === 'closed') ? raw : null;
    } catch (_) { return null; }
  }

  function savePromptCollapseValue(sessionId, promptKey, value) {
    try {
      if (typeof localStorage === 'undefined' || !sessionId || !promptKey) return;
      localStorage.setItem(promptCollapseStorageKey(sessionId, promptKey), value);
    } catch (_) {}
  }

  function removePromptCollapseValue(sessionId, promptKey) {
    try {
      if (typeof localStorage === 'undefined' || !sessionId || !promptKey) return;
      localStorage.removeItem(promptCollapseStorageKey(sessionId, promptKey));
    } catch (_) {}
  }

  // Resolves { key, open } for a prompt (or the pre-first-prompt "setup" turn
  // via explicitKey). Manual choices win (checked in-memory first, then
  // localStorage, lazily hydrating + migrating onto the primary/durable key);
  // otherwise auto = isLatestPrompt.
  function resolvePromptCollapse(ws, sessionId, msg, messageIndex, isLatestPrompt, explicitKey) {
    if (!ws) return { key: explicitKey || 'i0', open: !!isLatestPrompt };
    if (!ws.promptCollapse || typeof ws.promptCollapse !== 'object') ws.promptCollapse = {};
    var keys = explicitKey ? [explicitKey] : promptCollapseKeyCandidates(msg, messageIndex);
    var primaryKey = keys[0];
    var manualKey = null;
    var manualValue = null;
    for (var i = 0; i < keys.length; i++) {
      if (Object.prototype.hasOwnProperty.call(ws.promptCollapse, keys[i])) {
        manualKey = keys[i];
        manualValue = ws.promptCollapse[keys[i]];
        break;
      }
    }
    if (!manualKey) {
      for (var j = 0; j < keys.length; j++) {
        var stored = loadPromptCollapseValue(sessionId, keys[j]);
        if (stored) {
          manualKey = keys[j];
          manualValue = stored;
          ws.promptCollapse[keys[j]] = stored;
          break;
        }
      }
    }
    if (manualKey && manualKey !== primaryKey) {
      ws.promptCollapse[primaryKey] = manualValue;
      delete ws.promptCollapse[manualKey];
      savePromptCollapseValue(sessionId, primaryKey, manualValue);
      removePromptCollapseValue(sessionId, manualKey);
      manualKey = primaryKey;
    }
    var open = manualKey ? (manualValue === 'open') : !!isLatestPrompt;
    return { key: primaryKey, open: open };
  }

  function setPromptCollapseState(ws, sessionId, promptKey, isOpen) {
    if (!ws || !promptKey) return;
    if (!ws.promptCollapse || typeof ws.promptCollapse !== 'object') ws.promptCollapse = {};
    var value = isOpen ? 'open' : 'closed';
    ws.promptCollapse[promptKey] = value;
    savePromptCollapseValue(sessionId, promptKey, value);
  }

  // Guards a details' `.open` write we perform programmatically (initial
  // render, bulk expand/collapse-all, force-open-while-generating) from being
  // mistaken for a user click by the 'toggle' listener attached below —
  // setting `.open` via script fires an async 'toggle' event indistinguishable
  // from a real click, so we flag exactly the one event our own write causes.
  var _memdaPromptDetailsProgrammaticToggle = (typeof WeakSet === 'function') ? new WeakSet() : null;

  function setDetailsOpenProgrammatic(details, open) {
    if (!details || details.open === !!open) return;
    if (_memdaPromptDetailsProgrammaticToggle) _memdaPromptDetailsProgrammaticToggle.add(details);
    details.open = !!open;
  }

  function renderMemdaTurn(messagesArea, id, turn, turnIndex, ws) {
    if (!messagesArea || !turn) return;
    var firstItem = turn.prompt || (turn.responses && turn.responses[0]) || null;
    _removeEmptyAndLoadingState(messagesArea);
    if (firstItem) _maybeAppendDateDivider(messagesArea, firstItem.message);

    var section = document.createElement('section');
    section.className = 'memda-turn' + (turn.prompt ? '' : (turn.kind === 'unattributed' ? ' memda-turn-unattributed' : ' setup-turn')) + (turn.isLatestPrompt ? ' latest-prompt-turn' : '');
    section.dataset.memdaSessionId = id;
    section.dataset.memdaTurnIndex = String(turnIndex);

    if (turn.prompt) {
      var promptWrap = document.createElement('div');
      promptWrap.className = 'memda-turn-prompt';
      promptWrap.dataset.memdaSessionId = id;
      promptWrap.dataset.memdaSkipDateDivider = '1';
      renderMessage(
        promptWrap,
        turn.prompt.message,
        turn.prompt.message.historyPromptPreview === true ? null : turn.prompt.messageIndex
      );
      section.appendChild(promptWrap);
    } else {
      var setupLabel = document.createElement('div');
      setupLabel.className = 'memda-turn-setup-label';
      setupLabel.textContent = turn.kind === 'unattributed' ? 'Unattributed output' : 'Session activity before the first prompt';
      section.appendChild(setupLabel);
    }

    var details = document.createElement('details');
    details.className = 'memda-turn-responses';
    details.dataset.memdaSessionId = id;
    // The auto-collapse rule is about PROMPTS ("newest prompt open,
    // rest collapsed") — a setup turn (session activity before the first
    // prompt) has no prompt to be "older" than, so it keeps the pre-existing
    // always-open default rather than inventing an undocumented collapse.
    var promptCollapseResolved = resolvePromptCollapse(
      ws, id,
      turn.prompt ? turn.prompt.message : null,
      turn.prompt ? turn.prompt.messageIndex : null,
      turn.prompt ? !!turn.isLatestPrompt : true,
      turn.prompt ? null : 'setup'
    );
    details.dataset.memdaPromptKey = promptCollapseResolved.key;
    setDetailsOpenProgrammatic(details, promptCollapseResolved.open);
    details.addEventListener('toggle', (function(promptKey) {
      return function() {
        if (_memdaPromptDetailsProgrammaticToggle && _memdaPromptDetailsProgrammaticToggle.has(details)) {
          _memdaPromptDetailsProgrammaticToggle.delete(details);
          return;
        }
        var wsNow = getState(id);
        if (!wsNow) return;
        setPromptCollapseState(wsNow, id, promptKey, details.open);
      };
    })(promptCollapseResolved.key));

    var summary = document.createElement('summary');
    summary.className = 'memda-turn-response-summary';
    var chevron = document.createElement('span');
    chevron.className = 'memda-turn-chevron';
    chevron.textContent = '▶';
    summary.appendChild(chevron);
    var label = document.createElement('span');
    label.className = 'memda-turn-response-label';
    label.textContent = turn.prompt ? 'Responses' : 'Activity';
    summary.appendChild(label);
    var meta = document.createElement('span');
    meta.className = 'memda-turn-response-meta';
    meta.textContent = turnResponseSummary(turn, id, ws);
    summary.appendChild(meta);
    details.appendChild(summary);

    var body = document.createElement('div');
    body.className = 'memda-turn-response-body';
    body.dataset.memdaSessionId = id;
    body.dataset.memdaSkipDateDivider = '1';
    if (turn.isLatestPrompt) {
      var inlineWorkbar = document.createElement('div');
      inlineWorkbar.className = 'memda-inline-workbar-slot';
      inlineWorkbar.id = 'memda-inline-workbar-' + id;
      inlineWorkbar.style.display = 'none';
      body.appendChild(inlineWorkbar);
    }
    var responses = repairMemdaTurnResponsesForRender(turn.responses || []);
    var helpers = sessionRuntimeHelpers(); var part = helpers.partitionTurnResponses(responses, memdaMessageText);
    var thinkingFinalTs = (part.final && part.final.message && part.final.message.timestamp) || (part.terminalItem && part.terminalItem.message && part.terminalItem.message.timestamp) || '';
    var thinking = helpers.buildTurnThinkingDisclosure(part, { expanded: !!turn.isLatestPrompt, finalTimestamp: thinkingFinalTs, renderBody: function(text, key) { return renderMarkdownMessageBody(text, id, 'memda-reasoning-block-body'); }, stamp: stampHistoryIdentity }); var thinkingHidden = helpers.turnThinkingHiddenMeta(part);
    if (!responses.length) {
      var empty = document.createElement('div'); empty.className = 'memda-turn-empty';
      // A turn's own terminal outranks "no response yet".
      var emptyTerminal = helpers.turnTerminalOf(turn, ws.messages);
      var emptyPresentation = emptyTerminal ? terminalPresentation(emptyTerminal) : null;
      if (emptyPresentation) { empty.classList.add('memda-terminal-' + emptyPresentation.family); empty.textContent = emptyPresentation.icon + ' ' + emptyPresentation.label + ' — ' + emptyPresentation.reasonPhrase; }
      else if (turn.isLatestPrompt && ws.isGenerating) { empty.textContent = 'Waiting for Memda response…'; }
      else { empty.textContent = 'No response recorded'; empty.classList.add('memda-turn-empty-no-response'); }
      body.appendChild(empty);
    } else if (!part.final && part.terminal && part.terminal.status !== 'completed' && !part.rest.length) {
      body.appendChild(renderFailedTurnNarrationPanel('', part.terminal, id, (part.terminalItem && part.terminalItem.message && part.terminalItem.message.timestamp) || '', thinking));
    } else {
      if (!part.final && thinking) body.appendChild(thinking);
      for (var r = 0; r < responses.length; r++) {
        var respRenderer = helpers.v2KindRenderer(responses[r].message); if (respRenderer === 'turn-reasoning' || respRenderer === 'turn-terminal') continue;
        var _isFinalRow = responses[r] === part.final; renderMessage(body, messageWithProjectedResponseParts(responses[r]), responses[r].messageIndex, { isLatestPrompt: !!turn.isLatestPrompt, turnThinking: _isFinalRow ? thinking : null, turnTerminal: _isFinalRow ? part.terminal : null, thinkingHidden: _isFinalRow ? thinkingHidden : false }); // turn-owned disclosure/badge go to exactly one row
      }
    }
    details.appendChild(body);
    section.appendChild(details);
    messagesArea.appendChild(section);
  }

  function prependHistoryTurnsIncrementally(messagesArea, id, ws, previousMessages, scrollBefore) {
    if (!messagesArea || !ws || !Array.isArray(previousMessages) || !previousMessages.length) return false;
    messagesArea.dataset.memdaHistoryHasOlder = ws._histHasOlder === true ? 'true' : 'false';
    var boundaryIdentity = historyMessageIdentity(previousMessages[0]);
    if (!boundaryIdentity) return false;
    var messages = Array.isArray(ws.messages) ? ws.messages : [];
    var boundaryMessageIndex = -1;
    for (var index = 0; index < messages.length; index++) {
      if (historyMessageIdentity(messages[index]) === boundaryIdentity) {
        boundaryMessageIndex = index;
        break;
      }
    }
    if (boundaryMessageIndex <= 0) return false;
    var turns = groupMemdaMessagesIntoTurns(messages);
    var boundaryTurnIndex = -1;
    for (var turnIndex = 0; turnIndex < turns.length; turnIndex++) {
      var items = (turns[turnIndex].prompt ? [turns[turnIndex].prompt] : [])
        .concat(turns[turnIndex].responses || []);
      if (items.some(function(item) { return item.messageIndex === boundaryMessageIndex; })) {
        boundaryTurnIndex = turnIndex;
        break;
      }
    }
    if (boundaryTurnIndex < 0) return false;
    var firstExistingTurn = messagesArea.querySelector('.memda-turn');
    if (!firstExistingTurn) return false;
    var insertionPoint = firstExistingTurn;
    var oldDivider = firstExistingTurn.previousElementSibling;
    if (oldDivider && oldDivider.classList.contains('memda-date-divider')) insertionPoint = oldDivider;

    var scratch = document.createElement('div');
    scratch.dataset.lastDate = '';
    for (var renderIndex = 0; renderIndex <= boundaryTurnIndex; renderIndex++) {
      renderMemdaTurn(scratch, id, turns[renderIndex], renderIndex, ws);
    }
    var fragment = document.createDocumentFragment();
    while (scratch.firstChild) fragment.appendChild(scratch.firstChild);
    messagesArea.insertBefore(fragment, insertionPoint);
    if (oldDivider && oldDivider.parentNode === messagesArea) oldDivider.remove();
    if (firstExistingTurn.parentNode === messagesArea) firstExistingTurn.remove();

    var renderedTurns = messagesArea.querySelectorAll('.memda-turn');
    for (var renderedIndex = 0; renderedIndex < renderedTurns.length; renderedIndex++) {
      renderedTurns[renderedIndex].dataset.memdaTurnIndex = String(renderedIndex);
    }
    var previousHeight = Number(scrollBefore && scrollBefore.height) || 0;
    var previousTop = Number(scrollBefore && scrollBefore.top) || 0;
    messagesArea.scrollTop = previousTop + Math.max(0, messagesArea.scrollHeight - previousHeight);
    ws._sessionScroll = captureMemdaRenderScroll(messagesArea);
    syncPromptMessageDomIndices(id);
    return true;
  }

  function removeHistoryRepairWarning(messagesArea) {
    var warning = messagesArea && messagesArea.querySelector('.memda-history-repair-warning');
    if (warning) warning.remove();
  }

  function showHistoryRepairWarning(messagesArea, message, id, ws, hasTurns) {
    if (!messagesArea) return;
    if (historyRepairBannerHonestEnabled() && !hasTurns) {
      removeHistoryRepairWarning(messagesArea);
      return;
    }
    var warning = messagesArea.querySelector('.memda-history-repair-warning');
    if (!warning) {
      warning = document.createElement('div');
      warning.className = 'memda-history-integrity-banner memda-history-repair-warning';
      warning.setAttribute('role', 'alert');
      messagesArea.insertBefore(warning, messagesArea.firstChild);
    }
    warning.textContent = '';
    var copy = document.createElement('span');
    copy.textContent = ws && ws._historyRepairEscalated
      ? 'Still refreshing. The conversation view has not caught up yet.'
      : message;
    warning.appendChild(copy);
    if (!ws || !ws._historyRepairEscalated) return;
    var retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'memda-msg-action';
    retry.textContent = 'Retry';
    retry.addEventListener('click', function() { retryHistoryReprojection(id); });
    warning.appendChild(retry);
    var dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'memda-msg-action';
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', function() {
      setHistoryRepairState(ws, '', '');
      renderSession(id);
    });
    warning.appendChild(dismiss);
  }

  function requestHistoryReprojection(ws, reason) {
    if (!ws || ws._historyReprojectPending) return false;
    var id = String(ws.id || '');
    if (!id) {
      state.sessions.forEach(function(session, sessionId) {
        if (!id && session && session.memdaState === ws) id = sessionId;
      });
    }
    if (!id) return false;
    if (!ownsHistorySessionOwner(id, ws, ws.historyOperationController)) return false;
    if (!ws._historyRepairRegistry) {
      ws._historyRepairRegistry = HistoryRequestRegistry.createRepairRegistryState({
        requestSeq: Math.max(0, Number(ws._historyReprojectRequestId || 0)),
      });
    }
    var operation = HistoryRequestRegistry.registerRepairOperation(ws._historyRepairRegistry, {
      sessionId: id,
      requestedGeneration: Math.max(0, Number(ws._historyProjectionEpoch || 0)),
    });
    ws._historyReprojectPending = true;
    ws._historyReprojectCompleted = false;
    ws._historyReprojectRequestId = operation.requestId;
    return wsRequest(id, operation.deadlineKey, {
      type: 'memda-history-reproject',
      id: id,
      requestId: operation.requestId,
      reason: String(reason || 'client_projection_invalid'),
    }, MEMDA_REPROJECT_REQUEST_TIMEOUT_MS, function(latest) {
      markHistoryRequestTimedOut(id, latest, {
        latch: 'reproject', requestId: operation.requestId,
      });
    });
  }

  function handleHistoryReprojectResult(msg) {
    var id = String(msg && msg.id || '');
    var session = state.sessions.get(id);
    var ws = session && session.memdaState;
    if (!ws) return;
    if (!ownsHistorySessionOwner(id, ws, ws.historyOperationController)) return;
    var requestId = Number(msg && msg.requestId || 0);
    var admission = HistoryRequestRegistry.admitRepairReply(ws._historyRepairRegistry, {
      requestId: requestId,
    });
    if (!admission.accepted) {
      recordHistoryProtocolEvent(id, ws, 'history_repair_reply_unowned', {
        requestIdClass: requestId > 0 ? 'positive' : 'missing_or_zero',
        reason: admission.reason,
        activeRepairPresent: !!(ws._historyRepairRegistry
          && ws._historyRepairRegistry.activeRequestId),
      });
      return;
    }
    clearWsRequestDeadline(ws, admission.operation.deadlineKey);
    HistoryRequestRegistry.completeRepairOperation(
      ws._historyRepairRegistry,
      requestId,
      String(msg && msg.status || 'failed') === 'repaired'
        || String(msg && msg.status || 'failed') === 'noop'
        ? 'succeeded' : 'failed',
      String(msg && msg.status || 'failed'),
      Date.now()
    );
    ws._historyReprojectPending = false;
    ws._historyReprojectCompleted = true;
    var status = String(msg && msg.status || 'failed');
    if (status === 'repaired' || status === 'noop') {
      setHistoryRepairState(ws, '', '');
      if (status === 'noop' && historyRepairBannerHonestEnabled()
          && !((Array.isArray(ws.messages) && ws.messages.length)
            || (Array.isArray(ws.memdaTurns) && ws.memdaTurns.length))) return;
      requestHistory(id, 'history-reproject-result', { force: true });
      return;
    }
    if (status === 'deferred') {
      ws._historyDegraded = true;
      setHistoryRepairState(ws, 'rebuilding', 'Refreshing view…');
      scheduleHistoryAutoRetry(id, 'projection-repair-deferred');
      renderSession(id);
      return;
    }
    setHistoryRepairState(ws, 'failed', '');
    ws.historyIntegrityError = String(msg && msg.error || 'projection_repair_failed');
    renderSession(id);
  }

  function retryHistoryReprojection(id) {
    var ws = getState(id);
    if (!ws) return false;
    ws._historyInvalidVerdictCount = 0;
    ws._lastHistoryProjectionVerdict = '';
    ws._lastLocalHistoryInvalidVerdict = '';
    ws._historyReprojectPending = false;
    ws.historyIntegrityError = '';
    setHistoryRepairState(ws, 'rebuilding', 'Rebuilding conversation history…');
    var requested = requestHistoryReprojection(ws, 'user_retry');
    renderSession(id);
    return requested;
  }

  function renderMessagesIncrementally(id, ws, messagesArea, textarea) {
    if (!ws || !messagesArea) return;
    cancelMessageRender(ws);
    messagesArea.dataset.lastDate = '';
    messagesArea.dataset.memdaRenderState = 'idle';

    if (ws.historyIntegrityError) {
      var integrityBanner = document.createElement('div');
      integrityBanner.className = 'memda-history-integrity-banner';
      integrityBanner.setAttribute('role', 'status');
      var structural = isStructuralProjectionFailure(
        ws._historyProjectionStatus,
        ws.historyIntegrityError,
      );
      var copy = document.createElement('span');
      var usePlainStatusCopy = window.CTM_MEMDA_PLAIN_STATUS_COPY !== false;
      copy.textContent = structural
        ? (usePlainStatusCopy
          ? "Some events couldn't be linked into the conversation tree — showing the full log instead."
          : "This conversation's history is damaged (" + ws.historyIntegrityError
            + '). Showing every event in audit order.')
        : "Couldn't rebuild the conversation view.";
      integrityBanner.appendChild(copy);
      var retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'memda-msg-action';
      retry.textContent = 'Retry';
      retry.addEventListener('click', function() { retryHistoryReprojection(id); });
      integrityBanner.appendChild(retry);
      var details = document.createElement('button');
      details.type = 'button';
      details.className = 'memda-msg-action';
      details.textContent = 'Details';
      details.addEventListener('click', function() {
        var existing = integrityBanner.querySelector('.memda-history-integrity-details');
        if (existing) {
          existing.remove();
          return;
        }
        var detail = document.createElement('code');
        detail.className = 'memda-history-integrity-details';
        detail.textContent = [
          ws._historyProjectionStatus || 'invalid',
          ws.historyIntegrityError,
        ].filter(Boolean).join(': ');
        integrityBanner.appendChild(detail);
      });
      integrityBanner.appendChild(details);
      messagesArea.appendChild(integrityBanner);
    }
    if (Array.isArray(ws.diagnosticMessages) && ws.diagnosticMessages.length) {
      var diagnostics = document.createElement('details');
      diagnostics.className = 'memda-history-diagnostics';
      var diagnosticSummary = document.createElement('summary');
      diagnosticSummary.textContent = ws.diagnosticMessages.length + ' legacy runtime diagnostic'
        + (ws.diagnosticMessages.length === 1 ? '' : 's');
      diagnostics.appendChild(diagnosticSummary);
      var diagnosticList = document.createElement('div');
      diagnosticList.className = 'memda-history-diagnostic-list';
      ws.diagnosticMessages.forEach(function(message) {
        var item = document.createElement('div');
        item.className = 'memda-history-diagnostic';
        item.textContent = String(message.content || message.text || 'Runtime diagnostic');
        diagnosticList.appendChild(item);
      });
      diagnostics.appendChild(diagnosticList);
      messagesArea.appendChild(diagnostics);
    }

    var messages = appendOpenTurnActivityForRender(Array.isArray(ws.messages) ? ws.messages.slice() : [], ws);
    var messagesWithPromptPreview = prependOwningPromptPreviewForRender(messages, ws);
    var hasPromptPreview = messagesWithPromptPreview !== messages;
    messages = messagesWithPromptPreview;
    var turns = null;
    if (!hasPromptPreview && !ws.isGenerating && Array.isArray(ws.memdaTurns)
      && messages.length === (Number(ws.memdaTurnMessageCount || 0) || messages.length)) {
      turns = hydrateProjectedMemdaTurns(ws.memdaTurns, messages);
      // A live activity row the server's projection does not place needs the client grouping.
      var placed = new Set();
      (turns || []).forEach(function(turn) {
        if (turn.prompt) placed.add(turn.prompt.message);
        turn.responses.forEach(function(item) { placed.add(item.message); });
      });
      if (messages.some(function(message) { return message && message.liveActivity && !placed.has(message); })) turns = null;
    }
    if (!turns) turns = groupMemdaMessagesIntoTurns(messages);
    if (ws.historyRepairWarning) {
      showHistoryRepairWarning(messagesArea, ws.historyRepairWarning, id, ws, turns.length > 0);
    }
    if (!turns.length) {
      finalizeMessageRender(id, ws, messagesArea, textarea, Number(ws.messageRenderEpoch || 0));
      return;
    }

    var epoch = Number(ws.messageRenderEpoch || 0) + 1;
    ws.messageRenderEpoch = epoch;
    ws.renderPending = false;
    ws.renderingMessages = messages.length > MESSAGE_RENDER_SYNC_LIMIT;
    messagesArea.setAttribute('aria-busy', ws.renderingMessages ? 'true' : 'false');

    var index = 0;
    var renderOne = function() {
      renderMemdaTurn(messagesArea, id, turns[index], index, ws);
      index += 1;
    };

    if (messages.length <= MESSAGE_RENDER_SYNC_LIMIT) {
      // inject the existing slice budget (public/js/main-thread-budget.js)
      // so this loop yields when input is pending or an 8ms slice elapses,
      // resuming via the budget's own yield() continuation. Render order and
      // final DOM are unchanged — only the wall-clock schedule of
      // finalizeMessageRender can shift.
      var useSliceBudget = _memdaRenderBoundsEnabled() && typeof createSliceBudget === 'function';
      if (!useSliceBudget) {
        _ctmApplySpanMeasure('memda-render-sync', 0, function () {
          while (index < turns.length) renderOne();
        });
        finalizeMessageRender(id, ws, messagesArea, textarea, epoch);
        return;
      }
      var syncRenderBudget = createSliceBudget({ budgetMs: 8 });
      var runSyncRenderSlice = function () {
        // Same supersession guard as the async lane's appendBatch (and
        // finalizeMessageRender itself): once a newer render bumped the epoch or
        // the pane was rebuilt, a yielded continuation must stop dead — resuming
        // would paint stale turns into (or duplicate turns in) the new pane.
        if (!ws || Number(ws.messageRenderEpoch || 0) !== epoch || !messagesArea.isConnected) return;
        _ctmApplySpanMeasure('memda-render-sync', 0, function () {
          syncRenderBudget.start();
          while (index < turns.length) {
            renderOne();
            if (index < turns.length && syncRenderBudget.shouldYield()) break;
          }
        });
        if (index < turns.length) {
          syncRenderBudget.yield().then(runSyncRenderSlice);
          return;
        }
        finalizeMessageRender(id, ws, messagesArea, textarea, epoch);
      };
      runSyncRenderSlice();
      return;
    }

    messagesArea.dataset.memdaRenderState = 'rendering';
    var appendBatch = function() {
      if (!ws || Number(ws.messageRenderEpoch || 0) !== epoch || !messagesArea.isConnected) return;
      if (!isMemdaSessionVisible(id)) {
        ws.messageRenderFrame = 0;
        ws.renderingMessages = false;
        ws.renderPending = true;
        messagesArea.dataset.memdaRenderState = 'paused';
        messagesArea.setAttribute('aria-busy', 'false');
        releaseMemdaHistoryScrollGuard(ws);
        return;
      }

      var started = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      var rendered = 0;
      while (index < turns.length && rendered < MESSAGE_RENDER_BATCH_SIZE) {
        renderOne();
        rendered += 1;
        var now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        if (now - started >= MESSAGE_RENDER_FRAME_BUDGET_MS) break;
      }

      if (messagesArea && isMemdaSessionVisible(id) && Number(ws.editingMessageIndex) < 0 && !ws._scrollRestore) {
        // Only follow the bottom across incremental frames when the user was at/near
        // the bottom (or this is a forced/first render). If they scrolled up, leave
        // the position alone — finalizeMessageRender restores it once the render ends.
        var followBottom = ws._forceScrollNextRender || !ws._renderScroll || ws._renderScroll.near;
        if (followBottom) scrollToBottom(messagesArea, { force: true });
      }
      if (index < turns.length) {
        ws.messageRenderFrame = nextFrame(appendBatch);
        return;
      }
      finalizeMessageRender(id, ws, messagesArea, textarea, epoch);
      // Re-attach inline queued-prompt bubbles after a full message re-render.
    };

    appendBatch();
  }

  function activateSession(id) {
    var ws = getState(id);
    reconcileOutboxAgainstHistory(id);
    var messagesArea = document.getElementById('memda-messages-' + id);
    if (!ws || !messagesArea) return false;

    var remembered = ws._sessionScroll || captureMemdaSessionScroll(id, messagesArea);
    ws._forceScrollNextRender = false;
    if (messageRenderNeedsRestart(id)) {
      rerenderMemdaMessages(id, {
        wasNearBottom: remembered ? remembered.near : true,
        restoreScroll: remembered
      });
      return true;
    }

    if (restoreMemdaSessionScroll(messagesArea, remembered)) return true;
    scrollToBottom(messagesArea, { force: true });
    if (ws.renderingMessages) return true;
    ws._forceScrollNextRender = false;
    nextFrame(function() {
      if (!messagesArea.isConnected || !isMemdaSessionVisible(id)) return;
      scrollToBottom(messagesArea, { force: true });
    });
    return true;
  }

  function messageRenderNeedsRestart(id) {
    var ws = getState(id);
    return !!(ws && ws.renderPending);
  }

  function restartVisibleMessageRenderIfBusy(id, ws) {
    if (!ws || !ws.renderingMessages) return false;
    ws.renderPending = true;
    if (isMemdaSessionVisible(id)) {
      var composerSnapshot = captureComposerState(id);
      renderSession(id);
      restoreComposerState(id, composerSnapshot);
    }
    return true;
  }

  function isComposerTextTarget(target) {
    if (!target || !target.closest) return false;
    return !!target.closest('input, textarea, select, button, a, [contenteditable="true"], [contenteditable=""]');
  }

  function focusComposerForDirectInput(id, textarea) {
    if (!textarea || textarea.disabled || !shouldFocusComposer(id)) return false;
    try { textarea.focus({ preventScroll: true }); } catch (_) { textarea.focus(); }
    var pos = textarea.value.length;
    try { textarea.setSelectionRange(pos, pos); } catch (_) {}
    return true;
  }

  function dispatchComposerInput(textarea) {
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function replaceComposerRange(textarea, start, end, replacement, selectStart, selectEnd) {
    var before = textarea.value || '';
    try {
      textarea.setRangeText(replacement, start, end, 'end');
    } catch (_) {
      textarea.value = before.slice(0, start) + replacement + before.slice(end);
    }
    if (typeof selectStart === 'number' && typeof selectEnd === 'number') {
      try { textarea.setSelectionRange(selectStart, selectEnd); } catch (_) {}
    }
    dispatchComposerInput(textarea);
  }

  function wrapComposerSelection(textarea, prefix, suffix, placeholder) {
    var start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : textarea.value.length;
    var end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : start;
    var selected = textarea.value.slice(start, end);
    var inner = selected || placeholder || 'text';
    var replacement = prefix + inner + suffix;
    var innerStart = start + prefix.length;
    var innerEnd = innerStart + inner.length;
    replaceComposerRange(textarea, start, end, replacement, innerStart, innerEnd);
  }

  function selectedLineRange(textarea) {
    var value = textarea.value || '';
    var start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : value.length;
    var end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : start;
    var lineStart = value.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
    var lineEnd = value.indexOf('\n', end);
    if (lineEnd === -1) lineEnd = value.length;
    return { value: value, start: start, end: end, lineStart: lineStart, lineEnd: lineEnd };
  }

  function replaceSelectedLines(textarea, transform) {
    var range = selectedLineRange(textarea);
    var block = range.value.slice(range.lineStart, range.lineEnd);
    var lines = block.split('\n');
    var next = transform(lines).join('\n');
    replaceComposerRange(textarea, range.lineStart, range.lineEnd, next, range.lineStart, range.lineStart + next.length);
  }

  function toggleLinePrefix(textarea, prefix, matcher) {
    replaceSelectedLines(textarea, function(lines) {
      var nonEmpty = lines.filter(function(line) { return line.trim(); });
      var allPrefixed = nonEmpty.length > 0 && nonEmpty.every(function(line) { return matcher.test(line); });
      return lines.map(function(line) {
        if (!line.trim()) return line;
        if (allPrefixed) return line.replace(matcher, '$1');
        return line.replace(/^(\s*)/, '$1' + prefix);
      });
    });
  }

  function toggleOrderedLines(textarea) {
    replaceSelectedLines(textarea, function(lines) {
      var nonEmpty = lines.filter(function(line) { return line.trim(); });
      var ordered = nonEmpty.length > 0 && nonEmpty.every(function(line) { return /^(\s*)\d+\.\s+/.test(line); });
      var n = 1;
      return lines.map(function(line) {
        if (!line.trim()) return line;
        if (ordered) return line.replace(/^(\s*)\d+\.\s+/, '$1');
        return line.replace(/^(\s*)/, function(_, indent) { return indent + (n++) + '. '; });
      });
    });
  }

  function toggleHeadingLine(textarea) {
    replaceSelectedLines(textarea, function(lines) {
      var firstDone = false;
      return lines.map(function(line) {
        if (firstDone || !line.trim()) return line;
        firstDone = true;
        if (/^\s*#{1,6}\s+/.test(line)) return line.replace(/^(\s*)#{1,6}\s+/, '$1');
        return line.replace(/^(\s*)/, '$1## ');
      });
    });
  }

  function wrapCodeBlock(textarea) {
    var range = selectedLineRange(textarea);
    var block = range.value.slice(range.lineStart, range.lineEnd);
    var fenced = /^```\n[\s\S]*\n```$/.test(block.trim());
    var next = fenced
      ? block.trim().replace(/^```\n?/, '').replace(/\n?```$/, '')
      : '```\n' + (block || 'code') + '\n```';
    replaceComposerRange(textarea, range.lineStart, range.lineEnd, next, range.lineStart, range.lineStart + next.length);
  }

  function insertMarkdownLink(textarea) {
    var start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : textarea.value.length;
    var end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : start;
    var selected = textarea.value.slice(start, end) || 'link text';
    var replacement = '[' + selected + '](https://)';
    var urlStart = start + selected.length + 3;
    replaceComposerRange(textarea, start, end, replacement, urlStart, urlStart + 'https://'.length);
  }

  function applyComposerMarkdown(id, action) {
    var root = document.getElementById('memda-session-' + id);
    var textarea = root && root.querySelector('.memda-input');
    if (!textarea) return;
    try { textarea.focus({ preventScroll: true }); } catch (_) { textarea.focus(); }
    switch (action) {
      case 'bold': wrapComposerSelection(textarea, '**', '**', 'bold text'); break;
      case 'italic': wrapComposerSelection(textarea, '*', '*', 'italic text'); break;
      case 'code': wrapComposerSelection(textarea, '`', '`', 'code'); break;
      case 'link': insertMarkdownLink(textarea); break;
      case 'heading': toggleHeadingLine(textarea); break;
      case 'bullet': toggleLinePrefix(textarea, '- ', /^(\s*)[-*]\s+/); break;
      case 'ordered': toggleOrderedLines(textarea); break;
      case 'quote': toggleLinePrefix(textarea, '> ', /^(\s*)>\s?/); break;
      case 'codeblock': wrapCodeBlock(textarea); break;
      case 'preview':
        var ws = getState(id);
        if (ws) ws.composerPreviewOpen = !ws.composerPreviewOpen;
        syncComposerPreview(id);
        break;
    }
  }

  function handleComposerFormattingShortcut(id, textarea, e) {
    if (!e || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return false;
    var key = String(e.key || '').toLowerCase();
    var action = key === 'b' ? 'bold'
      : key === 'i' ? 'italic'
      : key === 'k' ? 'link'
      : key === 'e' ? 'code'
      : '';
    if (!action) return false;
    e.preventDefault();
    e.stopPropagation();
    applyComposerMarkdown(id, action);
    return true;
  }

  function insertComposerText(textarea, text) {
    text = String(text || '');
    if (!text) return;
    var start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : textarea.value.length;
    var end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : start;
    try {
      textarea.setRangeText(text, start, end, 'end');
    } catch (_) {
      textarea.value = textarea.value.slice(0, start) + text + textarea.value.slice(end);
      var pos = start + text.length;
      try { textarea.setSelectionRange(pos, pos); } catch (_) {}
    }
    dispatchComposerInput(textarea);
  }

  function getComposerTextarea(id) {
    var root = document.getElementById('memda-session-' + id);
    return root && root.querySelector('.memda-input');
  }

  function loadMemdaCommandCatalog() {
    if (Array.isArray(_memdaCommandCatalog)) return Promise.resolve(_memdaCommandCatalog);
    if (_memdaCommandCatalogPromise) return _memdaCommandCatalogPromise;
    _memdaCommandCatalogPromise = fetch('/api/memda/coding/commands')
      .then(function(response) {
        if (!response || !response.ok) throw new Error('command_catalog_unavailable');
        return response.json();
      })
      .then(function(payload) {
        _memdaCommandCatalog = Array.isArray(payload?.data) ? payload.data.map(function(command) {
          return {
            name: String(command?.name || ''),
            description: String(command?.description || ''),
          };
        }).filter(function(command) { return command.name.charAt(0) === '/'; }) : [];
        return _memdaCommandCatalog;
      })
      .catch(function() {
        _memdaCommandCatalog = [];
        return _memdaCommandCatalog;
      })
      .finally(function() { _memdaCommandCatalogPromise = null; });
    return _memdaCommandCatalogPromise;
  }

  function memdaCommandPicker(id) {
    return document.getElementById('memda-command-picker-' + id);
  }

  function hideMemdaCommandPicker(id) {
    var picker = memdaCommandPicker(id);
    if (picker) {
      picker.hidden = true;
      picker.dataset.activeIndex = '0';
      while (picker.firstChild) picker.removeChild(picker.firstChild);
    }
    if (_memdaCommandPickerOpenId === id) _memdaCommandPickerOpenId = '';
  }

  function selectMemdaCommand(id, textarea, command) {
    if (!textarea || !command?.name) return false;
    textarea.value = command.name + ' ';
    textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
    rememberComposerTextarea(id, textarea);
    syncComposerChrome(id, textarea);
    hideMemdaCommandPicker(id);
    textarea.focus();
    return true;
  }

  function renderMemdaCommandPicker(id, textarea, commands) {
    var picker = memdaCommandPicker(id);
    if (!picker) return;
    while (picker.firstChild) picker.removeChild(picker.firstChild);
    if (!commands.length) {
      hideMemdaCommandPicker(id);
      return;
    }
    commands.forEach(function(command, index) {
      var item = document.createElement('button');
      item.type = 'button';
      item.className = 'memda-command-picker-item' + (index === 0 ? ' active' : '');
      item.dataset.index = String(index);
      item.dataset.command = command.name;
      var name = document.createElement('span');
      name.className = 'memda-command-picker-name';
      name.textContent = command.name;
      var description = document.createElement('span');
      description.className = 'memda-command-picker-description';
      description.textContent = command.description;
      item.appendChild(name);
      item.appendChild(description);
      item.addEventListener('mousedown', function(event) { event.preventDefault(); });
      item.addEventListener('click', function() { selectMemdaCommand(id, textarea, command); });
      picker.appendChild(item);
    });
    picker.dataset.activeIndex = '0';
    picker.hidden = false;
    _memdaCommandPickerOpenId = id;
  }

  function updateMemdaCommandPicker(id, textarea) {
    if (!textarea) return;
    var beforeCursor = textarea.value.slice(0, Number(textarea.selectionStart) || 0);
    if (textarea.selectionStart !== textarea.selectionEnd
        || beforeCursor.charAt(0) !== '/'
        || /\s/.test(beforeCursor)) {
      hideMemdaCommandPicker(id);
      return;
    }
    var query = beforeCursor.toLowerCase();
    loadMemdaCommandCatalog().then(function(commands) {
      if (textarea.isConnected === false) return;
      var current = textarea.value.slice(0, Number(textarea.selectionStart) || 0).toLowerCase();
      if (current !== query) return;
      renderMemdaCommandPicker(id, textarea, commands.filter(function(command) {
        return command.name.toLowerCase().indexOf(query) === 0;
      }));
    });
  }

  function handleMemdaCommandPickerKeydown(id, textarea, event) {
    var picker = memdaCommandPicker(id);
    if (!picker || picker.hidden) return false;
    var items = Array.from(picker.querySelectorAll('.memda-command-picker-item'));
    if (!items.length) return false;
    var activeIndex = Math.max(0, Math.min(items.length - 1, Number(picker.dataset.activeIndex) || 0));
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      hideMemdaCommandPicker(id);
      return true;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      items[activeIndex].classList.remove('active');
      activeIndex = (activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[activeIndex].classList.add('active');
      items[activeIndex].scrollIntoView({ block: 'nearest' });
      picker.dataset.activeIndex = String(activeIndex);
      return true;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      var command = (_memdaCommandCatalog || []).find(function(candidate) {
        return candidate.name === items[activeIndex].dataset.command;
      });
      return selectMemdaCommand(id, textarea, command);
    }
    return false;
  }

  function nextAttachmentLabel(ws) {
    var attachments = ws && Array.isArray(ws.inputAttachments) ? ws.inputAttachments : [];
    var max = attachments.length;
    attachments.forEach(function(att) {
      var match = String(att && att.label || '').match(/\[Image #(\d+)\]/i);
      if (match) max = Math.max(max, Number(match[1]) || 0);
    });
    return '[Image #' + (max + 1) + ']';
  }

  function insertAttachmentToken(id, label) {
    var textarea = getComposerTextarea(id);
    if (!textarea || !label) return;
    var value = textarea.value || '';
    if (value.indexOf(label) >= 0) return;
    var prefix = value && !/\s$/.test(value) ? ' ' : '';
    insertComposerText(textarea, prefix + label + ' ');
  }

  function removeAttachmentToken(id, label) {
    var textarea = getComposerTextarea(id);
    if (!textarea || !label) return;
    var escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    textarea.value = String(textarea.value || '')
      .replace(new RegExp('\\s*' + escaped + '\\s*', 'g'), ' ')
      .replace(/[ \t]{2,}/g, ' ')
      .trimStart();
    dispatchComposerInput(textarea);
    syncComposerChrome(id, textarea);
  }

  function copyAttachmentReference(att, mode) {
    var value = mode === 'url'
      ? absoluteUrl(att && att.url || '')
      : String(att && (att.path || att.url || att.filename) || '');
    if (!value) {
      if (typeof toast === 'function') toast('No image reference available', { type: 'warning', duration: 1800, key: 'memda-image-reference-unavailable', rateLimitMs: 0 });
      return;
    }
    // the async API then the execCommand fallback; the site keeps its own wording.
    CtmClientPlatform.copyText(value).then(function(result) {
      if (result && result.ok) {
        if (typeof toast === 'function') toast(mode === 'url' ? 'Image URL copied' : 'Image path copied', { type: 'success', duration: 1800 });
        return;
      }
      if (typeof toast === 'function') toast('Copy failed: ' + ((result && result.error) || 'clipboard unavailable'), { type: 'error', key: 'memda-image-copy-failed', rateLimitMs: 0 });
    });
  }

  function deleteComposerText(textarea, direction) {
    var value = textarea.value || '';
    var start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : value.length;
    var end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : start;
    if (start === end) {
      if (direction === 'forward') {
        if (end >= value.length) return;
        end += 1;
      } else {
        if (start <= 0) return;
        start -= 1;
      }
    }
    try {
      textarea.setRangeText('', start, end, 'end');
    } catch (_) {
      textarea.value = value.slice(0, start) + value.slice(end);
      try { textarea.setSelectionRange(start, start); } catch (_) {}
    }
    dispatchComposerInput(textarea);
  }

  function redirectComposerKeydown(id, e) {
    if (!e || isComposerTextTarget(e.target)) return;
    var ws = getState(id);
    if (!ws || ws.surfaceView !== 'web') return;
    if (e.key === 'Escape') {
      confirmCancelActiveRun(id, e);
      return;
    }
    if (isMacCtrlVPasteShortcut(e)) {
      var pasteContainer = document.getElementById('memda-session-' + id);
      var pasteTextarea = pasteContainer && pasteContainer.querySelector('.memda-input');
      if (!focusComposerForDirectInput(id, pasteTextarea)) return;
      e.preventDefault();
      e.stopPropagation();
      handleCtrlVPaste(id, pasteTextarea);
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    var printable = e.key && e.key.length === 1;
    var editingKey = e.key === 'Backspace' || e.key === 'Delete';
    var enterKey = e.key === 'Enter';
    if (!printable && !editingKey && !enterKey) return;
    var container = document.getElementById('memda-session-' + id);
    var textarea = container && container.querySelector('.memda-input');
    if (!focusComposerForDirectInput(id, textarea)) return;
    e.preventDefault();
    e.stopPropagation();
    if (printable) {
      insertComposerText(textarea, e.key);
    } else if (e.key === 'Backspace') {
      deleteComposerText(textarea, 'backward');
    } else if (e.key === 'Delete') {
      deleteComposerText(textarea, 'forward');
    } else if (enterKey && e.shiftKey) {
      insertComposerText(textarea, '\n');
    } else if (enterKey) {
      sendMessage(id);
    }
  }

  function redirectComposerPaste(id, e) {
    if (!e || isComposerTextTarget(e.target)) return;
    var ws = getState(id);
    if (!ws || ws.surfaceView !== 'web') return;
    var data = e.clipboardData;
    if (!data) return;
    var items = Array.from(data.items || []);
    var hasImage = items.some(function(item) {
      return item && item.type && item.type.indexOf('image/') === 0;
    });
    var text = '';
    try { text = data.getData('text/plain') || ''; } catch (_) {}
    if (!hasImage && !text) return;
    var container = document.getElementById('memda-session-' + id);
    var textarea = container && container.querySelector('.memda-input');
    if (!focusComposerForDirectInput(id, textarea)) return;
    e.preventDefault();
    e.stopPropagation();
    if (hasImage) handlePaste(id, e);
    if (text) insertComposerText(textarea, text);
  }

  function openImageViewer(url, label, focusSessionId) {
    if (!url) return;
    var overlay = document.createElement('div');
    overlay.className = 'memda-image-viewer';
    overlay.tabIndex = -1;
    var img = document.createElement('img');
    img.src = url;
    img.alt = label || 'Attached image';
    overlay.appendChild(img);
    var close = function() {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
      if (focusSessionId) focusInput(focusSessionId);
    };
    var onKey = function(e) {
      if (e.key === 'Escape') close();
    };
    overlay.addEventListener('click', close);
    img.addEventListener('click', function(e) { e.stopPropagation(); });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
    overlay.focus();
  }

  function renderAttachmentStrip(id, attachments, editable, options) {
    var strip = document.createElement('div');
    var context = editable ? 'composer' : ((options && options.context) || 'message');
    strip.className = 'memda-attachment-strip ' + context;
    for (var i = 0; i < (attachments || []).length; i++) {
      var a = attachments[i] || {};
      var thumb = document.createElement('button');
      thumb.type = 'button';
      var label = a.label || ('[Image #' + (i + 1) + ']');
      if (a.pending || a.status === 'failed') {
        var failed = a.status === 'failed';
        thumb.className = 'memda-attachment-thumb ' + (failed
          ? 'memda-attachment-thumb--failed' : 'memda-attachment-thumb--pending');
        thumb.disabled = !failed;
        thumb.title = failed ? (a.error || 'Upload failed') : label + ' — uploading';
        if (!failed) {
          var spinner = document.createElement('span');
          spinner.className = 'memda-attachment-spinner';
          spinner.setAttribute('aria-hidden', 'true');
          thumb.appendChild(spinner);
        }
        var pendingToken = document.createElement('span');
        pendingToken.className = 'memda-attachment-token';
        pendingToken.textContent = failed ? 'failed' : (a.status === 'uploading' && Number.isFinite(a.progress)
          ? 'uploading ' + Math.round(a.progress * 100) + '%' : (a.status || 'queued'));
        thumb.appendChild(pendingToken);
        if (failed && editable && a._uploadBlob) {
          var retry = document.createElement('span');
          retry.className = 'memda-attachment-retry';
          retry.textContent = 'Retry';
          retry.setAttribute('role', 'button');
          retry.tabIndex = 0;
          retry.addEventListener('click', (function(idx) {
            return function(e) {
              e.preventDefault();
              e.stopPropagation();
              retryFailedAttachment(id, idx);
            };
          })(i));
          retry.addEventListener('keydown', (function(idx) {
            return function(e) {
              if (e.key !== 'Enter' && e.key !== ' ') return;
              e.preventDefault();
              retryFailedAttachment(id, idx);
            };
          })(i));
          thumb.appendChild(retry);
        }
        if (editable) {
          var pendingRemove = document.createElement('span');
          pendingRemove.className = 'memda-attachment-remove';
          pendingRemove.textContent = '×';
          pendingRemove.title = 'Remove image';
          pendingRemove.addEventListener('click', (function(idx) {
            return function(e) {
              e.preventDefault();
              e.stopPropagation();
              var ws = getState(id);
              if (ws && Array.isArray(ws.inputAttachments)) {
                var removed = ws.inputAttachments.splice(idx, 1)[0];
                removeAttachmentToken(id, removed && removed.label);
                renderComposerAttachments(id);
                updateSendButton(id, !!ws.isGenerating);
              }
            };
          })(i));
          thumb.appendChild(pendingRemove);
        }
        strip.appendChild(thumb);
        continue;
      }
      thumb.className = 'memda-attachment-thumb';
      thumb.title = label + ' — click to preview, right-click for path or URL';
      thumb.dataset.index = String(i);
      thumb.dataset.label = label;
      thumb.setAttribute('aria-label', label + ' image attachment');
      var img = document.createElement('img');
      img.src = a.url || '';
      img.alt = a.filename || 'Attached image';
      thumb.appendChild(img);
      var token = document.createElement('span');
      token.className = 'memda-attachment-token';
      token.textContent = label;
      thumb.appendChild(token);
      thumb.addEventListener('click', (function(att) {
        return function(e) {
          e.preventDefault();
          openImageViewer(att.url, att.filename, id);
        };
      })(a));
      thumb.addEventListener('contextmenu', (function(att) {
        return function(e) {
          e.preventDefault();
          copyAttachmentReference(att, e.shiftKey ? 'url' : 'path');
        };
      })(a));
      if (editable) {
        var remove = document.createElement('span');
        remove.className = 'memda-attachment-remove';
        remove.textContent = '\u00d7';
        remove.title = 'Remove image';
        remove.addEventListener('click', (function(idx) {
          return function(e) {
            e.preventDefault();
            e.stopPropagation();
            var ws = getState(id);
            if (!ws || !Array.isArray(ws.inputAttachments)) return;
            var removed = ws.inputAttachments.splice(idx, 1)[0];
            removeAttachmentToken(id, removed && removed.label);
            renderComposerAttachments(id);
            focusInput(id);
          };
        })(i));
        thumb.appendChild(remove);
      }
      strip.appendChild(thumb);
    }
    return strip;
  }

  function renderComposerAttachments(id) {
    var ws = getState(id);
    var slot = document.getElementById('memda-attachments-' + id);
    if (!ws || !slot) return;
    while (slot.firstChild) slot.removeChild(slot.firstChild);
    if (!ws.inputAttachments.length) {
      slot.style.display = 'none';
      return;
    }
    slot.style.display = 'flex';
    slot.appendChild(renderAttachmentStrip(id, ws.inputAttachments, true));
  }

  async function uploadAttachmentBlob(blob, filename, options) {
    options = options || {};
    var safeName = sanitizeImageFilename(filename, extensionForMime(blob && blob.type));
    var normalized = null;
    var data = await window.CTMUploader.upload({
      url: '/api/images/upload?prompt_id=0&defer_row=1&filename=' + encodeURIComponent(safeName) + tokenParam(),
      method: 'POST',
      headers: { 'Content-Type': (blob && blob.type) || 'image/png' },
      body: blob,
      requestId: options.requestId,
      onChange: options.onChange,
      normalize: async function() {
        normalized = window.CTMImage && typeof window.CTMImage.normalizeForProvider === 'function'
          ? await window.CTMImage.normalizeForProvider(blob, { filename: safeName })
          : { blob: blob, filename: safeName, mimeType: (blob && blob.type) || 'image/png', resized: false };
        var uploadName = normalized.filename || safeName;
        return {
          url: '/api/images/upload?prompt_id=0&defer_row=1&filename=' + encodeURIComponent(uploadName) + tokenParam(),
          headers: { 'Content-Type': normalized.mimeType || (blob && blob.type) || 'image/png' },
          body: normalized.blob || blob,
        };
      },
    });
    if (!data.filename) throw new Error(data.error || 'Image upload failed');
    normalized = normalized || { filename: safeName, mimeType: (blob && blob.type) || 'image/png' };
    return {
      id: data.id,
      filename: data.filename,
      url: imageUrl(data.filename),
      path: data.path || '',
      imageWidth: normalized.width || null,
      imageHeight: normalized.height || null,
      originalWidth: normalized.originalWidth || null,
      originalHeight: normalized.originalHeight || null,
      resizedForProvider: !!normalized.resized
    };
  }

  function hasPendingAttachments(ws) {
    return !!(ws && Array.isArray(ws.inputAttachments)
      && ws.inputAttachments.some(function(a) { return a && (a.pending || a.status === 'failed'); }));
  }

  function hasFailedAttachments(ws) {
    return !!(ws && Array.isArray(ws.inputAttachments)
      && ws.inputAttachments.some(function(a) { return a && a.status === 'failed'; }));
  }

  async function completePendingAttachment(id, pendingKey) {
    var ws = getState(id);
    if (!ws) return;
    var pending = ws.inputAttachments.find(function(a) { return a && a._pendingKey === pendingKey; });
    if (!pending || !pending._uploadBlob) return;
    pending.pending = true;
    pending.status = 'queued';
    pending.error = '';
    renderComposerAttachments(id);
    updateSendButton(id, !!ws.isGenerating);
    try {
      var img = await uploadAttachmentBlob(pending._uploadBlob, pending._uploadFilename, {
        requestId: pending.requestId,
        onChange: function(uploadState) {
          // The transport's `ready` is not attachment-ready: the awaited result swap
          // below is the single place an attachment becomes ready, because it is the
          // only one that carries the image url. Marking the pending object ready here
          // would draw a clickable thumb with an empty src for the whole window
          // between the transport finishing and that swap, and a click would no-op.
          if (uploadState.status === 'ready') return;
          var current = ws.inputAttachments.find(function(a) { return a && a._pendingKey === pendingKey; });
          if (!current) return;
          current.status = uploadState.status;
          current.progress = uploadState.progress;
          current.pending = uploadState.status !== 'ready' && uploadState.status !== 'failed';
          current.error = uploadState.reason || '';
          renderComposerAttachments(id);
          updateSendButton(id, !!ws.isGenerating);
        },
      });
      img.label = pending.label;
      img.type = 'image';
      img.name = img.filename || pending.name;
      img.mediaType = pending.mediaType;
      img.pending = false;
      img.status = 'ready';
      var idx = ws.inputAttachments.findIndex(function(a) { return a && a._pendingKey === pendingKey; });
      if (idx >= 0) ws.inputAttachments[idx] = img;
      renderComposerAttachments(id);
    } catch (err) {
      var failed = ws.inputAttachments.find(function(a) { return a && a._pendingKey === pendingKey; });
      if (failed) {
        failed.pending = false;
        failed.status = 'failed';
        failed.error = err && err.message ? err.message : 'Upload failed';
      }
      renderComposerAttachments(id);
      throw err;
    } finally {
      updateSendButton(id, !!ws.isGenerating);
    }
  }

  function retryFailedAttachment(id, index) {
    var ws = getState(id);
    var pending = ws && ws.inputAttachments[index];
    if (!pending || pending.status !== 'failed' || !pending._uploadBlob) return;
    completePendingAttachment(id, pending._pendingKey).catch(function(err) {
      console.error('[memda-session] image retry failed:', err);
    });
  }

  async function attachImageBlob(id, blob, filename) {
    var ws = getState(id);
    if (!ws || !blob) return;
    var label = nextAttachmentLabel(ws);
    var safeName = sanitizeImageFilename(filename, extensionForMime(blob.type));
    var pendingKey = 'pending-' + Date.now() + '-' + Math.floor(Math.random() * 1e9);
    var requestId = globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
      ? globalThis.crypto.randomUUID() : pendingKey;
    ws.inputAttachments.push({
      type: 'image', label: label, name: safeName,
      mediaType: blob.type || 'image/png', pending: true, status: 'queued', progress: 0,
      requestId: requestId, _pendingKey: pendingKey, _uploadBlob: blob, _uploadFilename: filename,
    });
    insertAttachmentToken(id, label);
    renderComposerAttachments(id);
    updateSendButton(id, !!ws.isGenerating);
    focusInput(id);
    return completePendingAttachment(id, pendingKey);
  }

  async function handlePaste(id, e) {
    var items = e.clipboardData && e.clipboardData.items ? Array.from(e.clipboardData.items) : [];
    var images = items.filter(function(item) { return item.type && item.type.indexOf('image/') === 0; });
    if (!images.length) return;
    e.preventDefault();
    for (var i = 0; i < images.length; i++) {
      var blob = images[i].getAsFile && images[i].getAsFile();
      if (!blob) continue;
      try {
        await attachImageBlob(id, blob, 'memda-paste-' + Date.now() + '-' + i + extensionForMime(blob.type));
      } catch (err) {
        console.error('[memda-session] image paste failed:', err);
        if (typeof toast === 'function') toast('Image paste failed: ' + (err && err.message ? err.message : err), { type: 'error', key: 'memda-image-paste-failed:' + id, sessionId: id });
      }
    }
  }

  function isMacCtrlVPasteShortcut(e) {
    if (!e || e.type !== 'keydown') return false;
    if (!e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false;
    if (String(e.key || '').toLowerCase() !== 'v') return false;
    // the ONE client-OS detector; the shortcut's own behaviour is unchanged.
    return CtmClientPlatform.isMacClient();
  }

  async function readNavigatorClipboardImages() {
    if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') return [];
    var files = [];
    var items = await navigator.clipboard.read();
    for (var i = 0; i < (items || []).length; i++) {
      var item = items[i];
      var types = Array.from(item && item.types || []);
      var imageType = types.find(function(type) {
        return String(type || '').indexOf('image/') === 0;
      });
      if (!imageType || typeof item.getType !== 'function') continue;
      var blob = await item.getType(imageType);
      if (!blob || String(blob.type || imageType).indexOf('image/') !== 0) continue;
      files.push({ blob: blob, filename: 'memda-ctrl-v-' + Date.now() + '-' + files.length + extensionForMime(blob.type || imageType) });
    }
    return files;
  }

  async function handleCtrlVPaste(id, textarea) {
    var imageReadError = null;
    try {
      var images = [];
      try {
        images = await readNavigatorClipboardImages();
      } catch (err) {
        imageReadError = err;
      }
      if (images.length) {
        for (var i = 0; i < images.length; i++) {
          await attachImageBlob(id, images[i].blob, images[i].filename);
        }
        return;
      }
      if (textarea && navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
        var text = await navigator.clipboard.readText();
        if (text) insertComposerText(textarea, text);
        if (text) return;
      }
      if (imageReadError) throw imageReadError;
    } catch (err) {
      console.error('[memda-session] Ctrl+V clipboard paste failed:', err);
      if (typeof toast === 'function') toast('Ctrl+V paste failed: ' + (err && err.message ? err.message : err), { type: 'error', key: 'memda-paste-failed:' + id, sessionId: id });
    }
  }

  function triggerImageUpload(id) {
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.multiple = true;
    input.onchange = async function() {
      var files = Array.from(input.files || []);
      for (var i = 0; i < files.length; i++) {
        try {
          await attachImageBlob(id, files[i], files[i].name);
        } catch (err) {
          console.error('[memda-session] image upload failed:', err);
          if (typeof toast === 'function') toast('Image upload failed: ' + (err && err.message ? err.message : err), { type: 'error', key: 'memda-image-upload-failed:' + id, sessionId: id });
        }
      }
    };
    input.click();
  }

  function createComposerToolbar(id) {
    var toolbar = document.createElement('div');
    toolbar.className = 'memda-md-toolbar';
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('aria-label', 'Markdown formatting');
    var groups = [
      [
        { action: 'bold', label: 'B', title: 'Bold (Cmd/Ctrl+B)', aria: 'Bold' },
        { action: 'italic', label: 'I', title: 'Italic (Cmd/Ctrl+I)', aria: 'Italic' },
        { action: 'code', label: 'Code', title: 'Inline code (Cmd/Ctrl+E)', aria: 'Inline code' },
        { action: 'link', label: 'Link', title: 'Link (Cmd/Ctrl+K)', aria: 'Link' }
      ],
      [
        { action: 'heading', label: 'H2', title: 'Heading', aria: 'Heading' },
        { action: 'bullet', label: '- List', title: 'Bulleted list', aria: 'Bulleted list' },
        { action: 'ordered', label: '1. List', title: 'Numbered list', aria: 'Numbered list' },
        { action: 'quote', label: 'Quote', title: 'Quote', aria: 'Quote' },
        { action: 'codeblock', label: '{ }', title: 'Code block', aria: 'Code block' }
      ],
      [
        { action: 'preview', label: 'Preview', title: 'Toggle markdown preview', aria: 'Toggle markdown preview', toggle: true }
      ]
    ];
    groups.forEach(function(group) {
      var wrap = document.createElement('div');
      wrap.className = 'memda-md-toolbar-group';
      group.forEach(function(item) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'memda-md-btn';
        btn.dataset.mdAction = item.action;
        btn.title = item.title;
        btn.setAttribute('aria-label', item.aria);
        if (item.toggle) btn.setAttribute('aria-pressed', 'false');
        btn.textContent = item.label;
        btn.addEventListener('mousedown', function(e) {
          // Keep the textarea selection alive while the toolbar is clicked.
          e.preventDefault();
        });
        btn.addEventListener('click', function(e) {
          e.preventDefault();
          applyComposerMarkdown(id, item.action);
        });
        wrap.appendChild(btn);
      });
      toolbar.appendChild(wrap);
    });
    return toolbar;
  }

  function setMemdaSurface(id, ws, surface, options) {
    options = options || {};
    surface = surface === 'conv' ? 'conv' : 'web';
    if (!ws) ws = getState(id);
    if (!ws) return false;
    var changed = ws.surfaceView !== surface;
    ws.surfaceView = surface;
    var session = state.sessions.get(id);
    if (session) {
      session.surfacePreference = surface;
      session.surface_preference = surface;
      if (session.meta) {
        session.meta.surfacePreference = surface;
        session.meta.surface_preference = surface;
      }
    }
    if (changed && options.remember !== false && typeof send === 'function') {
      send({ type: 'session-surface-preference', id: id, surface: surface, source: options.source || 'user' });
      window.setSessionNavigationView?.(surface === 'conv' ? 'conversation' : 'terminal'); window._ctmWriteSessionHash?.(id);
    }
    if (changed) rerenderMemdaSessionPreservingComposer(id);
    return true;
  }

  function activeSessionIdForConversation(conversationId) {
    var targetId = String(conversationId || '');
    var activeSessionId = '';
    if (!targetId || !state || !state.sessions || typeof state.sessions.forEach !== 'function') return activeSessionId;
    state.sessions.forEach(function(session, sessionId) {
      var meta = session && (session.meta || session);
      var candidate = meta && (meta.chatSessionId || meta.chat_session_id
        || meta.agentSessionId || meta.agent_session_id);
      if (String(candidate || '') === targetId) activeSessionId = sessionId;
    });
    return activeSessionId;
  }

  function appendSessionDetailEvidence(row, entries) {
    var evidence = document.createElement('dl');
    evidence.className = 'memda-session-details-evidence';
    (entries || []).forEach(function(entry) {
      if (!entry || entry[1] == null || entry[1] === '') return;
      var dt = document.createElement('dt');
      dt.textContent = entry[0];
      var dd = document.createElement('dd');
      dd.textContent = String(entry[1]);
      evidence.appendChild(dt);
      evidence.appendChild(dd);
    });
    if (evidence.childNodes.length) row.appendChild(evidence);
  }

  function renderSessionDetailsDrawer(id, ws) {
    var drawer = document.createElement('aside');
    drawer.className = 'memda-session-details-drawer';
    drawer.id = 'memda-session-details-' + id;
    drawer.hidden = !ws.detailsOpen;
    drawer.setAttribute('aria-label', 'Session details');
    if (!ws.detailsOpen) return drawer;

    var drawerHeader = document.createElement('div');
    drawerHeader.className = 'memda-session-details-header';
    var title = document.createElement('h2');
    title.textContent = 'Session details';
    drawerHeader.appendChild(title);
    var close = document.createElement('button');
    close.type = 'button';
    close.className = 'memda-session-details-close';
    close.setAttribute('aria-label', 'Close session details');
    close.title = 'Close session details';
    close.textContent = '×';
    close.onclick = function() {
      ws.detailsOpen = false;
      rerenderMemdaSessionPreservingComposer(id);
    };
    drawerHeader.appendChild(close);
    drawer.appendChild(drawerHeader);

    var contextSection = document.createElement('section');
    contextSection.className = 'memda-session-details-section';
    var contextTitle = document.createElement('h3');
    contextTitle.textContent = 'Context';
    contextSection.appendChild(contextTitle);
    var contextMessages = Array.isArray(ws.diagnosticContextMessages) ? ws.diagnosticContextMessages : [];
    if (!contextMessages.length) {
      var diagnosticsResource = ws._canonicalDiagnosticsResource || { status: ws._canonicalDiagnosticsLoaded ? 'ready' : 'idle' };
      var contextEmpty = document.createElement('p');
      contextEmpty.className = 'memda-session-details-empty';
      contextEmpty.textContent = diagnosticsResource.status === 'error'
        ? 'Context diagnostics unavailable.'
        : (diagnosticsResource.status === 'ready'
          ? 'No context snapshot has been recorded yet.'
          : 'Loading context diagnostics…');
      contextSection.appendChild(contextEmpty);
      if (diagnosticsResource.status === 'error') {
        var retryDiagnostics = document.createElement('button');
        retryDiagnostics.type = 'button';
        retryDiagnostics.className = 'memda-session-details-retry';
        retryDiagnostics.textContent = 'Retry';
        retryDiagnostics.onclick = function() { loadCanonicalDiagnostics(id, { force: true }); };
        contextSection.appendChild(retryDiagnostics);
      }
    } else {
      contextMessages.slice(0, 12).forEach(function(message) {
        var snapshot = message && message.metadata && message.metadata.contextSnapshot;
        var generation = message && message.metadata && message.metadata.contextGeneration;
        var row = document.createElement('div');
        row.className = 'memda-session-details-row';
        var rowTitle = document.createElement('strong');
        rowTitle.textContent = generation
          ? 'Generation ' + (generation.generation == null ? '—' : generation.generation)
          : 'Model input';
        row.appendChild(rowTitle);
        var rowMeta = document.createElement('span');
        var tokenCount = snapshot && snapshot.token_count;
        rowMeta.textContent = snapshot
          ? (tokenCount == null ? 'Token count unavailable' : tokenCount + ' tokens')
          : (generation && generation.reason || message.content || 'Context update');
        row.appendChild(rowMeta);
        if (snapshot) {
          appendSessionDetailEvidence(row, [
            ['Token source', snapshot.token_source || snapshot.source],
            ['Context window', snapshot.context_window],
            ['Model registry', snapshot.model_registry_id || snapshot.model_id],
            ['Provider request', snapshot.provider_request_ref || snapshot.request_id]
          ]);
          if (Array.isArray(snapshot.messages) && snapshot.messages.length) {
            var exactInput = document.createElement('details');
            exactInput.className = 'memda-session-details-input';
            var exactSummary = document.createElement('summary');
            exactSummary.textContent = 'Exact provider input';
            exactInput.appendChild(exactSummary);
            exactInput.addEventListener('toggle', function() {
              if (!exactInput.open || exactInput.dataset.loaded === 'true') return;
              var exactBody = document.createElement('pre');
              exactBody.textContent = JSON.stringify(snapshot.messages, null, 2);
              exactInput.appendChild(exactBody);
              exactInput.dataset.loaded = 'true';
            });
            row.appendChild(exactInput);
          }
        }
        contextSection.appendChild(row);
      });
    }
    drawer.appendChild(contextSection);

    var lineageSection = document.createElement('section');
    lineageSection.className = 'memda-session-details-section';
    var lineageTitle = document.createElement('h3');
    lineageTitle.textContent = 'Lineage';
    lineageSection.appendChild(lineageTitle);
    var canonicalLineage = ws.canonicalLineage;
    var lineageRows = [];
    if (canonicalLineage && canonicalLineage.parent) {
      lineageRows.push({ relation: 'Parent', session: canonicalLineage.parent });
    } else {
      lineageRows.push({ relation: 'Root session', session: null });
    }
    (canonicalLineage && canonicalLineage.children || []).forEach(function(child) {
      lineageRows.push({ relation: 'Child', session: child });
    });
    lineageRows.forEach(function(item) {
      var row = document.createElement('div');
      row.className = 'memda-session-details-row';
      var relative = item.session;
      var relativeLabel = relative && (relative.title || relative.id);
      var rowLabel = document.createElement('span');
      rowLabel.textContent = relativeLabel ? item.relation + ' · ' + relativeLabel : item.relation;
      row.appendChild(rowLabel);
      if (relative) {
        var relatedSessionId = activeSessionIdForConversation(relative.id);
        var openRelated = document.createElement('button');
        openRelated.type = 'button';
        openRelated.className = 'memda-msg-action';
        openRelated.textContent = 'Open session';
        openRelated.disabled = !relatedSessionId;
        openRelated.title = relatedSessionId
          ? 'Open the related session'
          : 'The related session is not currently active';
        openRelated.onclick = function() {
          if (relatedSessionId && typeof window.activateTab === 'function') window.activateTab(relatedSessionId);
        };
        row.appendChild(openRelated);
      }
      lineageSection.appendChild(row);
    });
    drawer.appendChild(lineageSection);
    return drawer;
  }

  function renderSessionInlineActivity(id, ws) {
    var messages = Array.isArray(ws && ws.activityMessages) ? ws.activityMessages : [];
    if (!messages.length) return null;
    var activity = document.createElement('details');
    activity.className = 'memda-session-inline-activity';
    var summary = document.createElement('summary');
    summary.textContent = 'Activity · ' + messages.length + (messages.length === 1 ? ' event' : ' events');
    activity.appendChild(summary);
    var body = document.createElement('div');
    body.className = 'memda-session-inline-activity-body';
    messages.forEach(function(message) {
      var card = renderCanonicalProjectionCard(id, message);
      if (card) body.appendChild(card);
    });
    if (!body.childNodes.length) return null;
    activity.appendChild(body);
    return activity;
  }

  function renderLineageBanner(id, ws) {
    var lineage = ws && ws.canonicalLineage;
    if (!lineage || !lineage.parent) return null;
    var banner = document.createElement('div');
    banner.className = 'memda-lineage-banner';
    var label = document.createElement('span');
    var forkTurn = lineage.session && lineage.session.forked_from_turn_seq;
    label.textContent = 'Forked from ' + (lineage.parent.title || lineage.parent.id || 'original session')
      + (forkTurn != null ? ' at turn ' + forkTurn : '');
    banner.appendChild(label);

    var originalSessionId = activeSessionIdForConversation(lineage.parent.id);
    var open = document.createElement('button');
    open.type = 'button';
    open.className = 'memda-msg-action';
    open.textContent = 'Open original';
    open.disabled = !originalSessionId;
    open.title = originalSessionId ? 'Open the source session' : 'The source session is not currently open';
    open.addEventListener('click', function() {
      if (originalSessionId && typeof window.activateTab === 'function') window.activateTab(originalSessionId);
    });
    banner.appendChild(open);
    return banner;
  }

  // ---------- renderSession ----------
  function renderSession(id) {
    var s = state.sessions.get(id);
    if (!s) return;
    var activeElement = document.activeElement;
    var focusedSurface = activeElement
      && activeElement.classList
      && activeElement.classList.contains('memda-surface-view')
      && activeElement.dataset
      && activeElement.id === 'memda-surface-tab-' + activeElement.dataset.surface + '-' + id
      ? activeElement.dataset.surface
      : '';
    var composerSnapshot = captureComposerState(id);
    var ws = getState(id);
    var outbox = promptOutbox();
    // see the matching comment in renderSession — hydrate the full list so an
    // 'acked-pending-echo' ghost still occupies its slot until the durable echo is proven
    // present in the rendered store.
    if (outbox) hydratePromptOutboxEntries(id, outbox.list(id));
    // Structural corruption must remain in the complete audit view across a
    // render. applyTreeProjection deliberately selects this fallback so
    // disconnected durable roots stay visible.
    if (ws.historyIntegrityError) {
      if (ws.historyView !== 'audit') setHistoryView(ws, 'audit');
    } else if (ws.historyView !== 'branch') {
      setHistoryView(ws, 'branch');
    }

    // Capture the user's scroll position from the OUTGOING messages area before we
    // rebuild it as a fresh node (scrollTop 0). finalizeMessageRender uses this to
    // either follow the bottom (user was at/near the bottom) or preserve the same
    // visible anchor (user had scrolled up to read). An explicit action sets
    // ws._forceScrollNextRender to override this and always land at the bottom.
    if (ws) {
      var outgoingArea = document.getElementById('memda-messages-' + id);
      ws._renderScroll = sessionRuntimeHelpers().selectRenderScroll(ws, captureMemdaRenderScroll(outgoingArea));
      ws._historyGenerationScrollRender = null;
      if (ws._renderScroll) ws._sessionScroll = ws._renderScroll;
      if (outgoingArea) guardMemdaHistoryScrollDuringRender(ws);
    }
    var initialComposerSnapshot = composerSnapshot || storedComposerSnapshot(id);

    var container = s.container || document.getElementById('memda-session-' + id);
    if (!container) return;
    s.container = container;

    // Build header \u2014 merged the previous two-row chrome
    // (header + toolbar) into a single row to reclaim ~40px of vertical space
    // on top of the ~36px reclaimed by the Reflow button removal.
    var header = document.createElement('div');
    header.className = 'memda-session-header';
    // Hoistable like a Claude/Codex `.session-toolbar`: when this session is the
    // active single-pane tab, `_syncTabbarSessionControls()` reparents this whole
    // header onto the right edge of the tab strip (see index.html). The
    // data-session-id lets that evict/restore loop track + return it.
    header.dataset.sessionId = id;

    // CTM-faithful single-row header: no title text, no brand icon, nothing on
    // the left. The session identity is the tab label above; this row is just
    // the right-aligned control cluster, mirroring the Claude/Codex header.

    // Meta leads the right-aligned cluster (folder · N msgs), separated by
    // middots. The working dir shows only its basename to stay compact on one
    // line; the full absolute path is on hover and in the click-to-edit picker.
    var meta = document.createElement('div');
    meta.className = 'session-meta';
    meta.id = 'memda-meta-' + id;
    var cwd = s.meta?.cwd || '';
    var msgCount = ws.messageCount || 0;
    var historyCounts = ws.historyCounts || null;
    // Working directory is editable: clicking it opens an inline input that
    // sends `update-session-cwd`. A Memda chat session is bound to the dir it
    // was created in; when the user wants work to happen elsewhere (e.g. "build
    // it under ~/projects/web-app, don't touch ~/projects/other-app") the model otherwise has to
    // prefix every run_shell with `cd <target>`, which trips the `cd * -> ask`
    // permission rule on every command. Setting the cwd here points the coding
    // runtime (effectiveCwd) at the intended dir so no `cd` prefix is needed.
    var cwdEl = renderSessionCwdControl(id, cwd);
    meta.appendChild(cwdEl);
    meta.appendChild(_metaSeparator());
    var countText = document.createElement('span');
    countText.className = 'session-meta-count';
    if (historyStatusForSession(id, ws) === 'loading' && msgCount === 0) {
      countText.textContent = 'Loading…';
    } else {
      countText.textContent = historyCounts
        ? historyCounts.events + ' events · ' + historyCounts.prompts + ' prompts'
        : msgCount + ' msgs';
    }
    meta.appendChild(countText);
    meta.appendChild(_metaSeparator());
    var surfaceViews = document.createElement('div');
    surfaceViews.className = 'memda-surface-views';
    surfaceViews.setAttribute('role', 'tablist');
    surfaceViews.setAttribute('aria-label', 'Session surface');
    [
      { id: 'web', label: 'Web', title: 'Interactive Memda session' },
      { id: 'conv', label: 'Conv', title: 'Normalized durable transcript' }
    ].forEach(function(item) {
      var viewButton = document.createElement('button');
      viewButton.type = 'button';
      viewButton.className = 'memda-surface-view' + (ws.surfaceView === item.id ? ' active' : '');
      viewButton.dataset.surface = item.id;
      viewButton.textContent = item.label;
      viewButton.title = item.title;
      viewButton.id = 'memda-surface-tab-' + item.id + '-' + id;
      viewButton.setAttribute('role', 'tab');
      viewButton.setAttribute('aria-controls', 'memda-surface-panel-' + item.id + '-' + id);
      viewButton.setAttribute('aria-selected', ws.surfaceView === item.id ? 'true' : 'false');
      viewButton.tabIndex = ws.surfaceView === item.id ? 0 : -1;
      viewButton.onclick = function() { setMemdaSurface(id, ws, item.id); };
      surfaceViews.appendChild(viewButton);
    });
    surfaceViews.addEventListener('keydown', function(event) {
      var tabs = Array.from(surfaceViews.querySelectorAll('[role="tab"]'));
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        var focused = tabs.indexOf(document.activeElement) >= 0 ? document.activeElement : tabs[0];
        if (focused) setMemdaSurface(id, ws, focused.dataset.surface);
        return;
      }
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return;
      event.preventDefault();
      var current = Math.max(0, tabs.indexOf(document.activeElement));
      var next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
        : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      tabs[next].focus();
    });
    meta.appendChild(surfaceViews);

    // Right side: cwd·msgs meta + model picker + stats + nav + actions. The
    // whole cluster is right-aligned (`.memda-header-right { margin-left:auto }`),
    // so the left of the row is intentionally empty — CTM-faithful.
    var headerRight = document.createElement('div');
    headerRight.className = 'memda-header-right';
    headerRight.appendChild(meta);

    var headerModelBtn = createModelPickerButton(id, 'header');
    headerRight.appendChild(headerModelBtn);

    // Cost chip. Token usage lives inside the Memda model picker so it matches
    // the Claude/Codex selector pattern.
    var statBadge = document.createElement('span');
    statBadge.className = 'memda-stat-badge';
    statBadge.id = 'memda-stats-' + id;
    statBadge.title = 'Cost (this session)';
    statBadge.style.display = 'none';
    headerRight.appendChild(statBadge);

    // Backwards-compat shadow nodes \u2014 older code paths look up the legacy
    // ids `memda-tokens-<id>` and `memda-cost-<id>`. Keep them as hidden
    // siblings so updates flow through; the visible chip is `memda-stats-<id>`.
    var tokenShadow = document.createElement('span');
    tokenShadow.id = 'memda-tokens-' + id;
    tokenShadow.style.display = 'none';
    tokenShadow.dataset.role = 'tokens-shadow';
    headerRight.appendChild(tokenShadow);
    var costShadow = document.createElement('span');
    costShadow.id = 'memda-cost-' + id;
    costShadow.style.display = 'none';
    costShadow.dataset.role = 'cost-shadow';
    headerRight.appendChild(costShadow);

    // Prompt navigation (was on the toolbar). Compact form, matches terminal styling.
    var msgNav = document.createElement('div');
    msgNav.className = 'prompt-nav memda-prompt-nav';
    msgNav.id = 'memda-prompt-nav-' + id;
    msgNav.style.position = 'relative';
    var prevBtn = document.createElement('button');
    prevBtn.className = 'prompt-nav-btn';
    prevBtn.dataset.dir = 'prev';
    prevBtn.title = 'Previous prompt (Alt+\u2191)';
    prevBtn.textContent = '\u25B2';
    prevBtn.onclick = function() { promptNavGo(id, -1); };
    msgNav.appendChild(prevBtn);
    var nextBtn = document.createElement('button');
    nextBtn.className = 'prompt-nav-btn';
    nextBtn.dataset.dir = 'next';
    nextBtn.title = 'Next prompt (Alt+\u2193)';
    nextBtn.textContent = '\u25BC';
    nextBtn.onclick = function() { promptNavGo(id, 1); };
    msgNav.appendChild(nextBtn);
    var responseToggle = document.createElement('button');
    responseToggle.className = 'prompt-nav-btn memda-response-toggle';
    responseToggle.dataset.role = 'responses-toggle';
    responseToggle.onclick = function() { toggleMemdaResponseCollapse(id); };
    msgNav.appendChild(responseToggle);
    headerRight.appendChild(msgNav);

    // Overflow menu (rare actions like Copy Command)
    var moreBtn = document.createElement('button');
    moreBtn.className = 'memda-header-overflow';
    moreBtn.title = 'More actions';
    moreBtn.textContent = '\u22EF';
    moreBtn.dataset.sessionId = id;
    moreBtn.onclick = function(ev) {
      ev.stopPropagation();
      _toggleHeaderOverflowMenu(id, moreBtn);
    };
    headerRight.appendChild(moreBtn);
    // "Review changes \u2192" now lives inside the \u22ef menu (CTM-consistent \u2014 no loose
    // right-side button; see _toggleHeaderOverflowMenu).

    header.appendChild(headerRight);
    var lineageBanner = renderLineageBanner(id, ws);
    var detailsDrawer = renderSessionDetailsDrawer(id, ws);

    var goalStripSlot = document.createElement('div');
    goalStripSlot.className = 'memda-goal-strip-slot';
    goalStripSlot.id = 'memda-goal-strip-' + id;
    goalStripSlot.hidden = true;

    // Messages area (tabindex=-1 allows focus on click for keyboard event capture)
    var messagesArea = document.createElement('div');
    messagesArea.className = 'memda-messages';
    messagesArea.id = 'memda-messages-' + id;
    messagesArea.dataset.memdaSessionId = id;
    messagesArea.dataset.memdaHistoryHasOlder = ws._histHasOlder === true ? 'true' : 'false';
    messagesArea.tabIndex = -1;
    // Lazy-load OLDER history pages when scrolled near the top (windowing). requestOlderHistory is
    // self-guarded (re-entrancy / no-older / mid-live-turn), so firing on every near-top scroll is safe.
    messagesArea.addEventListener('scroll', function() {
      var scrollState = getState(id);
      if (scrollState && !scrollState._forcingPresentScroll) {
        scrollState._followLive = isNearBottom(messagesArea);
        if (scrollState._followLive) scrollState._liveUnreadCount = 0;
        syncMemdaJumpPresentControl(id, scrollState);
      }
      if (scrollState && scrollState._suppressOlderHistoryScroll) return;
      if (scrollState && !scrollState._sessionScrollCaptureFrame) {
        scrollState._sessionScrollCaptureFrame = nextFrame(function() {
          scrollState._sessionScrollCaptureFrame = 0;
          if (isMemdaSessionVisible(id)) captureMemdaSessionScroll(id, messagesArea);
        });
      }
      if (messagesArea.scrollTop <= MEMDA_HISTORY_OLDER_SCROLL_PX) requestOlderHistory(id);
      if (messagesArea.scrollHeight - messagesArea.clientHeight - messagesArea.scrollTop
          <= MEMDA_HISTORY_OLDER_SCROLL_PX) {
        var newerState = getState(id);
        if (newerState && newerState._histHasNewer) requestNewerHistory(id, newerState);
      }
    }, { passive: true });

    var workbarSlot = document.createElement('div');
    workbarSlot.className = 'memda-workbar-slot';
    workbarSlot.id = 'memda-workbar-' + id;
    workbarSlot.style.display = 'none';

    var webSurface = document.createElement('section');
    webSurface.className = 'memda-web-surface';
    webSurface.id = 'memda-surface-panel-web-' + id;
    webSurface.setAttribute('role', 'tabpanel');
    webSurface.setAttribute('aria-labelledby', 'memda-surface-tab-web-' + id);
    webSurface.hidden = ws.surfaceView !== 'web';
    if (lineageBanner) webSurface.appendChild(lineageBanner);
    webSurface.appendChild(messagesArea);
    var jumpPresent = document.createElement('button');
    jumpPresent.type = 'button';
    jumpPresent.id = 'memda-history-jump-present-' + id;
    jumpPresent.className = 'memda-history-jump-present';
    jumpPresent.onclick = function() { jumpMemdaHistoryToPresent(id); };
    webSurface.appendChild(jumpPresent);
    syncMemdaJumpPresentControl(id, ws, jumpPresent);
    var inlineActivity = renderSessionInlineActivity(id, ws);
    if (inlineActivity) webSurface.appendChild(inlineActivity);
    webSurface.appendChild(workbarSlot);

    var convSurface = container.querySelector('.memda-conversation-surface');
    if (!convSurface && window.SessionSurfaceViews && typeof window.SessionSurfaceViews.createConversationView === 'function') {
      convSurface = window.SessionSurfaceViews.createConversationView(id);
      convSurface.classList.add('memda-conversation-surface');
    }
    if (convSurface) {
      convSurface.id = 'memda-surface-panel-conv-' + id;
      convSurface.setAttribute('aria-labelledby', 'memda-surface-tab-conv-' + id);
    }

    // ---- Composer cluster (resize handle + input bar + hints) ----
    // root-cause fix: this used to be rebuilt from scratch on every
    // renderSession call (many times/minute from websocket events, even on an
    // idle session) which tore the focused textarea out of the DOM — and
    // detaching a focused element blurs it, so every rebuild dropped focus to
    // BODY and disrupted typing. Now the whole cluster is built ONCE per
    // session container, wrapped in `.memda-composer-persist`, and never
    // detached again. Later renders only refresh the few bits that can
    // legitimately change out from under it (e.g. cwd).
    var persist = container.querySelector('.memda-composer-persist');
    var isFirstComposerBuild = !persist;
    var textarea;
    var sharedPrimitives = window.CTM_AGENT_UI_FLAGS && window.CTM_AGENT_UI_FLAGS.sharedRenderer === false ? null : window.AgentUIPrimitives;

    if (isFirstComposerBuild) {
      persist = document.createElement('div');
      persist.className = 'memda-composer-persist';
      persist.id = 'memda-composer-persist-' + id;

      var inputBar = document.createElement('div');
      inputBar.className = 'memda-input-bar';

      var inputStack = document.createElement('div');
      inputStack.className = 'memda-input-stack';

      var queuePreview = document.createElement('div');
      queuePreview.className = 'memda-queue-preview';
      queuePreview.id = 'memda-queue-preview-' + id;
      inputStack.appendChild(queuePreview);

      var attachmentPreview = document.createElement('div');
      attachmentPreview.className = 'memda-composer-attachments';
      attachmentPreview.id = 'memda-attachments-' + id;
      attachmentPreview.style.display = ws.inputAttachments && ws.inputAttachments.length ? 'flex' : 'none';
      inputStack.appendChild(attachmentPreview);

      var composerShell = document.createElement('div');
      composerShell.className = 'memda-composer-shell';
      composerShell.appendChild(createComposerToolbar(id));

      textarea = document.createElement('textarea');
      textarea.className = 'memda-input';
      textarea.id = 'memda-input-' + id;
      textarea.placeholder = 'Message Memda... paste images here';
      textarea.rows = 1;
      if (initialComposerSnapshot && initialComposerSnapshot.value) {
        textarea.value = initialComposerSnapshot.value;
      }
      textarea.dataset.skillAgent = 'memda';
      textarea.dataset.skillCwd = s.meta?.cwd || s.meta?.project_path || s.meta?.project || '';
      textarea.dataset.skillMode = 'memda-composer';
      textarea.dataset.skillPickerOwner = 'memda';
      // Stamp a monotonic id once, at build time only. captureComposerState /
      // restoreComposerState compare this to tell "still the same live node"
      // (skip restoring — it would clobber live typing) from "genuinely
      // rebuilt" (first render / container recreated — restore normally).
      textarea.dataset.composerEpoch = 'e' + (++_memdaComposerEpochSeq);
      textarea.addEventListener('keydown', function(e) {
        if (isMacCtrlVPasteShortcut(e)) {
          e.preventDefault();
          e.stopPropagation();
          handleCtrlVPaste(id, textarea);
          return;
        }
        if (handleComposerFormattingShortcut(id, textarea, e)) return;
        if (handleMemdaCommandPickerKeydown(id, textarea, e)) return;
        var pe = promptEditorApi();
        if (pe && typeof pe.onSlashPickerKeydown === 'function' && pe.onSlashPickerKeydown(e)) {
          return;
        }
        if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
          if (recallInputHistory(id, textarea, e.key === 'ArrowUp' ? -1 : 1)) {
            e.preventDefault();
            return;
          }
          if (shouldProtectDraftHistoryArrow(id, textarea, e.key)) {
            e.preventDefault();
            rememberComposerTextarea(id, textarea);
            return;
          }
        }
        if (e.key === 'Escape') {
          confirmCancelActiveRun(id, e);
          return;
        }
        if (e.key === 'Enter' && !e.shiftKey) {
          // an Enter that confirms an IME candidate composes text — it must not
          // send, and it must not preventDefault. keyCode 229 covers Safari's post-composition
          // keydown (WebKit 165004).
          if (CtmClientPlatform.isImeComposing(e)) return;
          // Shift+Enter inserts a newline. ⌘/Ctrl+Enter = "send now" (interrupt a
          // busy run and send next); plain Enter = send, or queue when busy.
          e.preventDefault();
          if (e.metaKey || e.ctrlKey) sendNow(id);
          else sendMessage(id);
        }
      });
      textarea.addEventListener('input', function() {
        var ws = getState(id);
        if (ws && ws.inputHistoryIdx !== -1) resetInputHistoryBrowse(ws);
        syncComposerChrome(id, textarea);
        updateMemdaCommandPicker(id, textarea);
        var pe = promptEditorApi();
        var beforeCursor = textarea.value.slice(0, Number(textarea.selectionStart) || 0);
        var isCodingCommand = beforeCursor.charAt(0) === '/' && !/\s/.test(beforeCursor);
        if (!isCodingCommand && pe && typeof pe.checkSlashTriggerAtCursor === 'function') {
          pe.checkSlashTriggerAtCursor(textarea);
        }
      });
      textarea.addEventListener('click', function() { rememberComposerSelection(id, textarea); });
      textarea.addEventListener('select', function() { rememberComposerSelection(id, textarea); });
      textarea.addEventListener('blur', function() {
        rememberComposerTextarea(id, textarea);
        setTimeout(function() {
          if (document.activeElement !== textarea) hideMemdaCommandPicker(id);
        }, 200);
        var pe = promptEditorApi();
        if (!pe || typeof pe.hideSlashPicker !== 'function') return;
        setTimeout(function() {
          if (document.activeElement !== textarea) pe.hideSlashPicker();
        }, 200);
      });
      textarea.addEventListener('paste', function(e) { handlePaste(id, e); });
      var commandPicker = document.createElement('div');
      commandPicker.className = 'memda-command-picker';
      commandPicker.id = 'memda-command-picker-' + id;
      commandPicker.setAttribute('role', 'listbox');
      commandPicker.hidden = true;
      composerShell.appendChild(commandPicker);
      composerShell.appendChild(textarea);

      var preview = document.createElement('div');
      preview.className = 'memda-md-preview';
      preview.id = 'memda-md-preview-' + id;
      preview.hidden = true;
      composerShell.appendChild(preview);

      // Persistent failed/interrupted turn action, built once immediately
      // above the composer and refreshed without replacing the live textarea.
      // and toggled by _updateMemdaInterruptedBanner (called from
      // updateHeaderStats on every relevant event) — never rebuilt, so it
      // never steals focus from a live composer the way a full rebuild would.
      var interruptedBanner = document.createElement('div');
      interruptedBanner.className = 'memda-interrupted-banner';
      interruptedBanner.id = 'memda-interrupted-banner-' + id;
      interruptedBanner.hidden = true;
      inputStack.appendChild(interruptedBanner);

      var busyHint = document.createElement('div');
      busyHint.className = 'memda-composer-busy-hint';
      busyHint.id = 'memda-composer-busy-hint-' + id;
      busyHint.setAttribute('role', 'status');
      busyHint.hidden = true;
      inputStack.appendChild(busyHint);

      inputStack.appendChild(composerShell);
      inputBar.appendChild(inputStack);

      var attachBtn = document.createElement('button');
      attachBtn.type = 'button';
      attachBtn.className = 'memda-attach-btn';
      attachBtn.title = 'Attach image';
      attachBtn.textContent = '+';
      attachBtn.onclick = function() { triggerImageUpload(id); };
      inputBar.appendChild(attachBtn);

      var interjectBtn = document.createElement('button');
      interjectBtn.type = 'button';
      interjectBtn.className = 'memda-interject-btn';
      interjectBtn.textContent = 'Interject now';
      interjectBtn.hidden = true;
      interjectBtn.onclick = function() { sendNow(id); };
      inputBar.appendChild(interjectBtn);

      var sendBtn = document.createElement('button');
      sendBtn.className = 'memda-send-btn';
      sendBtn.textContent = 'Send';
      sendBtn.onclick = function() { sendMessage(id); };
      inputBar.appendChild(sendBtn);

      var hints = document.createElement('div');
      hints.className = 'memda-input-hints';
      // Include the primary-modifier+Enter shortcut (newly accepted as alternate
      // send key). ChordLabel('Mod') is ⌘ on a Mac and Ctrl elsewhere.
      var sendChord = CtmClientPlatform.chordLabel('Mod');
      hints.textContent = 'Enter to send (queues while busy) · ' + sendChord + '+Enter to send now · Shift+Enter for newline · Up/Down for history · ' + sendChord + '+B/I/K · paste images to attach';

      if (sharedPrimitives && typeof sharedPrimitives.createComposer === 'function') {
        inputBar = sharedPrimitives.createComposer({ className: 'memda-input-bar-shared', contentNode: inputBar });
      }
      persist.appendChild(createComposerResizeHandle(id));
      persist.appendChild(inputBar);
      persist.appendChild(hints);

      // "restore on open": adopt a DB-backed draft from a previous page
      // load, but only into a genuinely empty composer (see the emptiness
      // checks inside).
      _maybeAdoptServerDraft(id, textarea);
    } else {
      textarea = persist.querySelector('.memda-input');
      if (textarea) {
        // The cwd can change later via the cwd editor; keep the persistent
        // textarea's skill-picker context in sync without rebuilding it.
        textarea.dataset.skillCwd = s.meta?.cwd || s.meta?.project_path || s.meta?.project || '';
      }
    }
    persist.style.display = ws.surfaceView === 'web' ? 'contents' : 'none';

    if (sharedPrimitives && typeof sharedPrimitives.createHeader === 'function') {
      header = sharedPrimitives.createHeader({}, { className: 'memda-session-header-shared', contentNode: header });
      // The tab-strip hoist operates on the direct child wrapper. Preserve the
      // same stable owner identity that the unwrapped header carries so it can
      // be parked, evicted, and restored without creating a duplicate row.
      header.dataset.sessionId = id;
    }

    // Assemble. The composer and normalized Conv surface are persistent. Web
    // is rebuilt from current Memda state without ever detaching the composer.
    if (isFirstComposerBuild) {
      while (container.firstChild) container.removeChild(container.firstChild);
      container.appendChild(header);
      container.appendChild(goalStripSlot);
      container.appendChild(webSurface);
      if (convSurface) container.appendChild(convSurface);
      container.appendChild(detailsDrawer);
      container.appendChild(persist);
    } else {
      var _memdaStaleChild = container.firstChild;
      while (_memdaStaleChild) {
        var _memdaNextStaleChild = _memdaStaleChild.nextSibling;
        if (_memdaStaleChild !== persist && _memdaStaleChild !== convSurface) container.removeChild(_memdaStaleChild);
        _memdaStaleChild = _memdaNextStaleChild;
      }
      container.insertBefore(header, persist);
      container.insertBefore(goalStripSlot, persist);
      container.insertBefore(webSurface, persist);
      if (convSurface) container.insertBefore(convSurface, persist);
      container.insertBefore(detailsDrawer, persist);
    }
    ensureMemdaActivityLiveRegion(id);
    // Hoist this freshly-built header onto the tab strip if this session is the
    // active single-pane tab (no-op otherwise — keyed off state.activeTab). This
    // re-runs the same reparent CTM uses for Claude/Codex toolbars, so a re-render
    // while active doesn't leave the header stranded as a band below the tabs.
    if (typeof window._syncTabbarSessionControls === 'function') window._syncTabbarSessionControls();
    renderGoalStrip(id, goalStripSlot);
    _ensureStatObserver(id);
    if (ws.surfaceView === 'web') _renderEmptyStateChipsIfNeeded(id, messagesArea);

    // Redirect keyboard input to the textarea (iTerm/Claude Code behavior):
    // clicking chat content is allowed for text selection, but typing refocuses input.
    // Guard against duplicate listeners since renderSession may be called multiple times.
    if (!container._memdaKeyRedirect) {
      container._memdaKeyRedirect = true;
      container.addEventListener('keydown', function(e) {
        redirectComposerKeydown(id, e);
      });
      container.addEventListener('paste', function(e) {
        redirectComposerPaste(id, e);
      });
    }

    renderWorkBar(id);
    renderQueuePreview(id);
    renderComposerAttachments(id);
    restoreComposerState(id, initialComposerSnapshot);
    updateSendButton(id, !!ws.isGenerating);
    _updateMemdaInterruptedBanner(id);
    if (ws.surfaceView === 'web' && (!initialComposerSnapshot || !initialComposerSnapshot.focused) && !focusedSurface) focusInput(id);
    if (window.SessionSurfaceViews && typeof window.SessionSurfaceViews.setConversationVisible === 'function' && convSurface) {
      window.SessionSurfaceViews.setConversationVisible(id, convSurface, ws.surfaceView === 'conv');
    }
    if (ws.surfaceView === 'web') renderMessagesIncrementally(id, ws, messagesArea, textarea);
    if (sessionRuntimeHelpers().liveActivityRedrawAfterRender(ws)) refreshLiveActivity(messagesArea, id, ws); // a rebuild above drops the card; see the helper

    // Projection and history refreshes can rebuild the hoisted header while the
    // user is navigating this manual-activation tablist. Restore logical focus
    // to the replacement tab instead of silently moving it to the composer.
    if (focusedSurface) {
      var replacementSurface = document.getElementById('memda-surface-tab-' + focusedSurface + '-' + id);
      if (replacementSurface && typeof replacementSurface.focus === 'function') {
        try { replacementSurface.focus({ preventScroll: true }); }
        catch (_) { replacementSurface.focus(); }
      }
    }

    loadMemdaModels().then(function() { syncMemdaModelButtons(id); }).catch(function() {});
    ensureMemdaBranchSnapshotLoaded(id);
  }

  // ---------- date divider ----------
  // Insert a horizontal date label whenever the message's local date differs
  // from the previous rendered message. Cached on the container as
  // dataset.lastDate so a second render pass doesn't re-emit dividers.
  function _maybeAppendDateDivider(container, msg) {
    if (!container || !msg || !msg.timestamp) return;
    if (container.dataset && container.dataset.memdaSkipDateDivider === '1') return;
    var d = new Date(msg.timestamp);
    if (isNaN(d.getTime())) return;
    var key = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    if (container.dataset.lastDate === key) return;
    container.dataset.lastDate = key;
    var divider = document.createElement('div');
    divider.className = 'memda-date-divider';
    var label = document.createElement('span');
    var optsToday = { weekday: 'short', month: 'short', day: 'numeric' };
    var now = new Date();
    var todayKey = now.getFullYear() + '-' + (now.getMonth() + 1) + '-' + now.getDate();
    label.textContent = key === todayKey ? 'Today' : d.toLocaleDateString(undefined, optsToday);
    divider.appendChild(label);
    container.appendChild(divider);
  }

  function renderBranchNav(id, messageIndex) {
    var ws = getState(id);
    if (!branchTreeActive(ws)) return null;
    var node = ws.messages[messageIndex];
    var pager = node && node.uuid ? pagerForNode(node.uuid, ws._branchTree) : null;
    if (!pager) return null;

    var nav = document.createElement('span');
    nav.className = 'memda-branch-nav';

    var previous = document.createElement('button');
    previous.type = 'button';
    previous.className = 'memda-msg-action';
    previous.textContent = '<';
    previous.title = 'Previous prompt version';
    previous.setAttribute('aria-label', 'Previous prompt version');
    previous.disabled = pager.index <= 0;
    previous.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      switchBranchTree(id, messageIndex, -1);
    });
    nav.appendChild(previous);

    var label = document.createElement('span');
    label.className = 'memda-branch-label';
    label.textContent = (pager.index + 1) + '/' + pager.total;
    label.title = 'Prompt versions';
    nav.appendChild(label);

    var next = document.createElement('button');
    next.type = 'button';
    next.className = 'memda-msg-action';
    next.textContent = '>';
    next.title = 'Next prompt version';
    next.setAttribute('aria-label', 'Next prompt version');
    next.disabled = pager.index >= pager.total - 1;
    next.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      switchBranchTree(id, messageIndex, 1);
    });
    nav.appendChild(next);
    return nav;
  }

  // Tree-mode pager switch: move the head leaf to the chosen sibling's newest
  // descendant and re-project. The whole old/new sub-thread follows automatically.
  function switchBranchTree(id, messageIndex, direction) {
    var ws = getState(id);
    if (!ws || !ws._branchTree) return;
    if (ws.isGenerating) {
      if (typeof toast === 'function') toast('Stop Memda before switching prompt versions.', { type: 'warning', duration: 2500, key: 'memda-stop-memda-switch-versions', rateLimitMs: 0 });
      return;
    }
    var node = ws.messages[messageIndex];
    if (!node || !node.uuid) return;
    var newHead = switchSiblingHead(node.uuid, direction, ws._branchTree);
    if (!newHead) return;
    ws.headUuid = newHead;
    ws.headFrozen = false; // an explicit pager choice picks a live leaf, never a frozen stop
    rebuildHistoryIntegrity(ws, { contextSnapshot: ws.historyIntegrity && ws.historyIntegrity.contextSnapshot });
    ws.activeBranchMessages = ws.historyIntegrity
      ? ws.historyIntegrity.activeBranchMessages.slice()
      : activePathFromHead(newHead, ws._branchTree);
    ws.historyView = 'branch';
    setHistoryView(ws, 'branch');
    ws.editingMessageIndex = -1;
    rerenderMemdaSessionPreservingComposer(id);
    saveMemdaBranchSnapshot(id);
  }

  async function forkPromptToNewSession(id, messageIndex, button) {
    var ws = getState(id);
    var message = ws && ws.messages && ws.messages[messageIndex];
    if (!ws || !message || !message.uuid) return;
    if (button) button.disabled = true;
    try {
      var response = await fetch(canonicalConversationUrl(id, '/fork'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + ((state && state.token) || '')
        },
        body: JSON.stringify({
          source_message_id: message.uuid,
          fork_mode: 'conversation_only'
        })
      });
      var payload = await response.json().catch(function() { return {}; });
      if (!response.ok) throw new Error(payload.error || 'Could not create the branched session');
      var child = payload.data || payload;
      var childId = child.ctmSessionId || child.ctm_session_id || child.sessionId || child.session_id;
      if (!childId) throw new Error('The branched session was not materialized');
      activateMaterializedChildSession(child);
    } catch (error) {
      if (typeof toast === 'function') {
        toast(error && error.message ? error.message : 'Could not create the branched session', { type: 'error', key: 'memda-branch-session-failed:' + id, sessionId: id });
      }
    } finally {
      if (button) button.disabled = false;
    }
  }

  function activateMaterializedChildSession(child, replacementPrompt, replacementSourceMessageId, attachments) {
    var childId = child && (child.ctmSessionId || child.ctm_session_id || child.sessionId || child.session_id);
    if (!childId) return Promise.reject(new Error('The child session id is missing'));
    return new Promise(function(resolve, reject) {
      var deadline = Date.now() + 5000;
      function activate() {
        var childState = state && state.sessions && state.sessions.get(childId);
        if (!childState) {
          if (Date.now() >= deadline) return reject(new Error('The child session did not become available'));
          if (typeof send === 'function') send({ type: 'get-sessions' });
          return setTimeout(activate, 50);
        }
        if (typeof window.activateTab === 'function') window.activateTab(childId);
        if (replacementPrompt && replacementSourceMessageId) {
          sendOutboundMessage(childId, replacementPrompt, attachments || [], {
            appendUser: false,
            recordHistory: false,
            retryOfMessageId: replacementSourceMessageId
          }).catch(function(error) {
            console.warn('[memda-session] branched retry send failed:', error && error.message || error);
          });
        }
        resolve(childState);
      }
      activate();
    });
  }

  function renderUserMessageActions(id, messageIndex) {
    var wrap = document.createElement('span');
    wrap.className = 'memda-msg-actions';
    var branchNav = renderBranchNav(id, messageIndex);
    if (branchNav) wrap.appendChild(branchNav);

    var edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'memda-msg-action';
    edit.textContent = 'Edit';
    edit.title = 'Edit and resend this prompt';
    edit.setAttribute('aria-label', 'Edit and resend prompt');
    edit.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      editMessage(id, messageIndex);
    });
    wrap.appendChild(edit);

    var del = document.createElement('button');
    del.type = 'button';
    del.className = 'memda-msg-action danger';
    var actionWs = getState(id);
    var actionMessage = actionWs && actionWs.messages && actionWs.messages[messageIndex];
    var deleteSourceId = promptPurgeSourceId(actionMessage);
    var deleteAddressable = !!deleteSourceId;
    var deleteReadiness = promptPurgeUiState(actionWs, deleteSourceId);
    var deletePending = !!(deleteReadiness && deleteReadiness.deleting);
    if (!deleteAddressable) {
      del.textContent = 'Delete prompt';
      del.disabled = true;
      del.title = 'This legacy prompt has no durable source identity and cannot be deleted safely';
      del.setAttribute('aria-label', 'Delete prompt unavailable: ' + del.title);
    } else {
      applyPromptPurgeButtonState(del, deleteReadiness);
    }
    del.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      deleteFromPrompt(id, messageIndex, del);
    });
    wrap.appendChild(del);
    if (deleteAddressable && !deletePending && !(deleteReadiness && deleteReadiness.checked)) {
      inspectPromptPurgeReadiness(id, actionMessage, del);
    }

    var more = document.createElement('details');
    more.className = 'memda-msg-more';
    var moreToggle = document.createElement('summary');
    moreToggle.className = 'memda-msg-action';
    moreToggle.textContent = '⋯';
    moreToggle.title = 'More prompt actions';
    moreToggle.setAttribute('aria-label', 'More prompt actions');
    more.appendChild(moreToggle);
    var moreMenu = document.createElement('div');
    moreMenu.className = 'memda-msg-more-menu';
    var fork = document.createElement('button');
    fork.type = 'button';
    fork.className = 'memda-msg-action';
    fork.textContent = 'Branch to new session…';
    fork.title = 'Create a separate live session through this prompt';
    fork.setAttribute('aria-label', 'Branch to new session');
    fork.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      more.open = false;
      forkPromptToNewSession(id, messageIndex, fork);
    });
    moreMenu.appendChild(fork);
    var revert = document.createElement('button');
    revert.type = 'button';
    revert.className = 'memda-msg-action';
    revert.textContent = 'Revert session through here';
    revert.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      more.open = false;
      var ws = getState(id);
      var prompt = ws && ws.messages && ws.messages[messageIndex];
      if (!prompt || !prompt.canonicalTurnId) return;
      fetch(canonicalConversationUrl(id, '/revert'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ through_turn_id: prompt.canonicalTurnId })
      }).then(function(response) {
        if (!response.ok) return response.json().then(function(payload) { throw new Error(payload.error || 'Revert failed'); });
        return refreshCanonicalProjections(id);
      }).catch(function(error) {
        if (typeof toast === 'function') toast(error.message || 'Revert failed', { type: 'error', key: 'memda-revert-failed:' + id, sessionId: id });
      });
    });
    moreMenu.appendChild(revert);
    more.appendChild(moreMenu);
    wrap.appendChild(more);
    return wrap;
  }

  function renderUserEditForm(id, messageIndex, msg) {
    var wrap = document.createElement('div');
    wrap.className = 'memda-edit-card';

    var textarea = document.createElement('textarea');
    textarea.className = 'memda-edit-input';
    var editWs = getState(id);
    var draft = editWs && editWs.editingMessageDraft;
    textarea.value = draft && draft.messageIndex === messageIndex
      ? String(draft.value || '')
      : (msg.content || '');
    textarea.rows = Math.min(10, Math.max(3, String(textarea.value || '').split('\n').length + 1));
    textarea.addEventListener('input', function() {
      var latest = getState(id);
      if (latest && latest.editingMessageIndex === messageIndex) {
        latest.editingMessageDraft = { messageIndex: messageIndex, value: textarea.value };
      }
    });
    textarea.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancelEdit(id);
      } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        submitEdit(id, messageIndex);
      }
    });
    wrap.appendChild(textarea);

    var hint = document.createElement('div');
    hint.className = 'memda-edit-hint';
    hint.textContent = 'Resending creates a new version. Later messages stay available in the version switcher.';
    wrap.appendChild(hint);

    var actions = document.createElement('div');
    actions.className = 'memda-edit-actions';
    var sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = 'memda-session-action-btn primary';
    sendBtn.textContent = 'Send';
    sendBtn.addEventListener('click', function(e) {
      e.preventDefault();
      submitEdit(id, messageIndex);
    });
    actions.appendChild(sendBtn);

    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'memda-session-action-btn';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', function(e) {
      e.preventDefault();
      cancelEdit(id);
    });
    actions.appendChild(cancelBtn);
    wrap.appendChild(actions);
    return wrap;
  }

  function renderMarkdownMessageBody(markdownText, sessionId, extraClass) {
    var content = document.createElement('div');
    content.className = 'memda-msg-body' + (extraClass ? ' ' + extraClass : '');
    var sanitized = renderMarkdown(stripToolControlMarkup(markdownText || ''));
    content.innerHTML = sanitized; // Safe: renderMarkdown() runs DOMPurify.sanitize()
    cleanupMarkdownArtifacts(content);
    addCopyButtonsToBlocks(content, sessionId);
    var imgs = content.querySelectorAll('img');
    for (var imgIndex = 0; imgIndex < imgs.length; imgIndex++) {
      imgs[imgIndex].addEventListener('click', function(e) {
        e.preventDefault();
        openImageViewer(e.currentTarget.getAttribute('src'), e.currentTarget.getAttribute('alt') || 'Image', sessionId);
      });
    }
    return content;
  }

  function automaticRetryPrompt(ws, text, attachments) {
    var messages = Array.isArray(ws && ws.messages) ? ws.messages : [];
    var prompt = messages.slice().reverse().find(function(message) {
      return message && message.role === 'user';
    });
    if (!prompt || !prompt.uuid || !Array.isArray(prompt.attempts) || prompt.content !== text) return null;
    if (JSON.stringify(prompt.attachments || []) !== JSON.stringify(attachments || [])) return null;
    var latest = prompt.attempts[prompt.attempts.length - 1];
    return latest && ['failed', 'cancelled', 'interrupted'].indexOf(latest.status) >= 0 ? prompt : null;
  }

  function linearContextThroughTurn(ws, turnId) {
    var source = Array.isArray(ws && ws.activeBranchMessages) ? ws.activeBranchMessages : [];
    var index = source.findIndex(function(message) {
      return message && message.role === 'user' && message.canonicalTurnId === turnId;
    });
    return index < 0 ? [] : source.slice(0, index + 1);
  }

  function retryCanonicalTurn(id, msg) {
    var ws = getState(id);
    if (!ws || ws.isGenerating || !msg || !msg.canonicalTurnId) return;
    var prompt = (ws.activeBranchMessages || []).find(function(message) {
      return message && message.role === 'user' && message.canonicalTurnId === msg.canonicalTurnId;
    });
    if (!prompt || !prompt.uuid) {
      if (typeof toast === 'function') toast('The prompt for this attempt is not available.', { type: 'error', key: 'memda-attempt-prompt-unavailable', rateLimitMs: 0 });
      return;
    }
    var priorContext = linearContextThroughTurn(ws, msg.canonicalTurnId);
    sendOutboundMessage(id, prompt.content || '', prompt.attachments || [], {
      appendUser: false,
      recordHistory: false,
      retryOfMessageId: prompt.uuid,
      contextMessages: priorContext
    }).catch(function(error) {
      console.warn('[memda-session] canonical retry send failed:', error && error.message || error);
    });
  }

  function renderAttemptControls(id, msg) {
    var attempts = Array.isArray(msg && msg.attempts) ? msg.attempts : [];
    if (!attempts.length) return null;
    if (msg.role === 'user') {
      var failed = attempts[attempts.length - 1];
      if (['failed', 'cancelled', 'interrupted'].indexOf(failed.status) < 0) return null;
      var failureControls = document.createElement('div');
      failureControls.className = 'memda-attempt-controls';
      var failureLabel = document.createElement('span');
      failureLabel.className = 'memda-attempt-label';
      failureLabel.textContent = 'Attempt ' + attempts.length + ' · ' + failed.status
        + (failed.error ? ' · ' + failed.error : '');
      failureControls.appendChild(failureLabel);
      var failureRetry = document.createElement('button');
      failureRetry.type = 'button';
      failureRetry.className = 'memda-msg-action';
      failureRetry.textContent = 'Retry';
      failureRetry.addEventListener('click', function() { retryCanonicalTurn(id, msg); });
      failureControls.appendChild(failureRetry);
      return failureControls;
    }
    var selectedId = msg.selectedAttemptId || msg.canonicalAttemptId || attempts[attempts.length - 1].id;
    var selectedIndex = Math.max(0, attempts.findIndex(function(attempt) { return attempt.id === selectedId; }));
    var selected = attempts[selectedIndex] || attempts[attempts.length - 1];
    var controls = document.createElement('div');
    controls.className = 'memda-attempt-controls';

    if (attempts.length > 1) {
      var picker = document.createElement('select');
      picker.className = 'memda-attempt-picker';
      picker.setAttribute('aria-label', 'Response attempt');
      attempts.forEach(function(attempt, index) {
        var option = document.createElement('option');
        option.value = attempt.id;
        option.selected = attempt.id === selected.id;
        option.textContent = 'Attempt ' + (index + 1) + ' of ' + attempts.length
          + (attempt.model_id ? ' · ' + attempt.model_id : '')
          + (attempt.status ? ' · ' + attempt.status : '');
        picker.appendChild(option);
      });
      picker.addEventListener('change', function() {
        var attempt = attempts.find(function(item) { return item.id === picker.value; });
        if (!attempt) return;
        var ws = getState(id);
        if (!ws._selectedCanonicalAttemptByTurn) ws._selectedCanonicalAttemptByTurn = Object.create(null);
        ws._selectedCanonicalAttemptByTurn[msg.canonicalTurnId] = attempt.id;
        refreshCanonicalProjections(id);
      });
      controls.appendChild(picker);
    } else {
      var label = document.createElement('span');
      label.className = 'memda-attempt-label';
      label.textContent = 'Attempt 1 of 1'
        + (selected.model_id ? ' · ' + selected.model_id : '')
        + (selected.status ? ' · ' + selected.status : '');
      controls.appendChild(label);
    }

    var retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'memda-msg-action';
    retry.textContent = ['failed', 'cancelled', 'interrupted'].indexOf(selected.status) >= 0 ? 'Retry' : 'Regenerate';
    retry.addEventListener('click', function() { retryCanonicalTurn(id, msg); });
    controls.appendChild(retry);

    var changeModel = document.createElement('button');
    changeModel.type = 'button';
    changeModel.className = 'memda-msg-action';
    changeModel.textContent = 'Change model';
    changeModel.addEventListener('click', function() { openMemdaModelPicker(id, changeModel); });
    controls.appendChild(changeModel);
    return controls;
  }

  function renderCanonicalActivityActions(id, msg) {
    var event = msg && msg.metadata && msg.metadata.canonicalEvent;
    if (!event) return null;
    var actions = document.createElement('div');
    actions.className = 'memda-canonical-actions';
    function post(label, suffix, body, confirmText) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'memda-msg-action';
      button.textContent = label;
      button.addEventListener('click', function() {
        if (confirmText && !window.confirm(confirmText)) return;
        button.disabled = true;
        fetch(canonicalConversationUrl(id, suffix), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body || {})
        }).then(function(response) {
          if (!response.ok) return response.json().then(function(payload) { throw new Error(payload.error || label + ' failed'); });
          return refreshCanonicalProjections(id);
        }).catch(function(error) {
          button.disabled = false;
          if (typeof toast === 'function') toast(error.message || label + ' failed', { type: 'error', key: 'memda-canonical-action-failed:' + id + ':' + label, sessionId: id });
        });
      });
      actions.appendChild(button);
    }
    if (event.event_type === 'session_reverted') {
      post('Redo revert', '/restore', {});
    }
    return actions.childNodes.length ? actions : null;
  }

  function renderCanonicalProjectionCard(id, msg) {
    var metadata = msg && msg.metadata || {};
    var contextSnapshot = metadata.contextSnapshot;
    var contextGeneration = metadata.contextGeneration;
    var lineage = metadata.lineage;
    if (!contextSnapshot && !contextGeneration && !lineage && !metadata.canonicalEvent) return null;
    var card = document.createElement('section');
    card.className = 'memda-canonical-projection-card';
    var title = document.createElement('strong');
    title.textContent = contextSnapshot ? 'Provider context snapshot'
      : contextGeneration ? 'Context generation ' + contextGeneration.generation
        : lineage ? 'Session lineage' : String(metadata.canonicalEvent.event_type || '').replace(/_/g, ' ');
    card.appendChild(title);
    if (contextSnapshot) {
      var evidence = document.createElement('dl');
      [
        ['Generation', contextSnapshot.context_generation],
        ['Tokens', contextSnapshot.token_count],
        ['Token source', contextSnapshot.token_source],
        ['Context window', contextSnapshot.context_window],
        ['Model registry', contextSnapshot.model_registry_id],
        ['Provider request', contextSnapshot.provider_request_ref]
      ].forEach(function(pair) {
        if (pair[1] == null || pair[1] === '') return;
        var dt = document.createElement('dt'); dt.textContent = pair[0]; evidence.appendChild(dt);
        var dd = document.createElement('dd'); dd.textContent = String(pair[1]); evidence.appendChild(dd);
      });
      card.appendChild(evidence);
      var details = document.createElement('details');
      var summary = document.createElement('summary'); summary.textContent = 'Exact provider input'; details.appendChild(summary);
      details.addEventListener('toggle', function() {
        if (!details.open || details.dataset.loaded === 'true') return;
        var pre = document.createElement('pre');
        pre.textContent = JSON.stringify(contextSnapshot.messages || [], null, 2);
        details.appendChild(pre);
        details.dataset.loaded = 'true';
      });
      card.appendChild(details);
    }
    if (contextGeneration) {
      var generationText = document.createElement('p');
      generationText.textContent = contextGeneration.summary || contextGeneration.reason || 'No summary';
      card.appendChild(generationText);
    }
    if (lineage) {
      [lineage.parent].concat(lineage.children || []).filter(Boolean).forEach(function(relative) {
        var row = document.createElement('div');
        row.textContent = relative.title || relative.id;
        var open = document.createElement('button');
        open.type = 'button'; open.className = 'memda-msg-action'; open.textContent = 'Open session';
        open.addEventListener('click', function() {
          var target = Array.from((state && state.sessions && state.sessions.values()) || []).find(function(session) {
            return String(session.chatSessionId || session.agentSessionId || '') === String(relative.id || '');
          });
          if (target && typeof window.activateTab === 'function') window.activateTab(target.id);
        });
        row.appendChild(open); card.appendChild(row);
      });
    }
    var activityActions = renderCanonicalActivityActions(id, msg);
    if (activityActions) card.appendChild(activityActions);
    return card;
  }

  function normalizedFinalAnswerHeading(line) {
    var heading = String(line || '').trim();
    heading = heading.replace(/^#{1,6}\s*/, '');
    heading = heading.replace(/^[>*\-\s]+/, '');
    heading = heading.replace(/\s*[：:]\s*$/, '');
    heading = heading.replace(/^\*\*/, '').replace(/\*\*$/, '');
    heading = heading.replace(/^__/, '').replace(/__$/, '');
    return heading.trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function isStructuredFinalAnswerHeading(line) {
    var heading = normalizedFinalAnswerHeading(line);
    return heading === 'fixed / done'
      || heading === 'fixed/done'
      || heading === 'fixed done'
      || heading === 'done'
      || heading === 'what changed'
      || heading === 'validation'
      || heading === 'unsolved / blocked'
      || heading === 'unsolved/blocked'
      || heading === 'blocked';
  }

  function looksLikeAgentWorkNarration(text) {
    var lines = String(text || '').split('\n');
    var checked = 0;
    for (var i = 0; i < lines.length && checked < 5; i++) {
      var line = String(lines[i] || '').trim();
      if (!line) continue;
      checked += 1;
      if (/^(i('|’)ll|i will|i need to|i have to|let me|first let me|now i need to|i('|’)m going to|i am going to|i('|’)ll start|i will start|i('|’)ll investigate)\b/i.test(line)) return true;
      if (/^(the user says|the user asked|this is the .* doc|no local response file|auth works)\b/i.test(line)) return true;
    }
    return false;
  }

  function isLikelyAnswerSectionHeading(line) {
    var raw = String(line || '').trim();
    if (!raw || raw.length > 72) return false;
    if (/^#{1,6}\s+\S/.test(raw)) return true;
    if (/^\*\*[^*]{2,64}\*\*:?\s*$/.test(raw)) return true;
    if (/^[A-Z][A-Za-z0-9 /&()'’.-]{1,52}:\s*$/.test(raw)) return true;
    var heading = normalizedFinalAnswerHeading(raw);
    return heading === 'bio/about'
      || heading === 'artwork corrections'
      || heading === 'music'
      || heading === 'note'
      || heading === 'notes'
      || heading === 'remaining'
      || heading === 'open items';
  }

  function splitMemdaStructuredFinalAnswer(text, enabled) {
    var fullText = typeof text === 'string' ? text : String(text || '');
    if (!enabled || !fullText.trim()) return { answer: fullText, narration: '' };
    var lines = fullText.split('\n');
    var offset = 0;
    var hasWorkNarration = looksLikeAgentWorkNarration(fullText);
    for (var lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      var line = lines[lineIndex];
      var isAnswerBoundary = isStructuredFinalAnswerHeading(line)
        || (hasWorkNarration && isLikelyAnswerSectionHeading(line));
      if (offset > 0 && isAnswerBoundary) {
        var narration = fullText.slice(0, offset).trim();
        var answer = fullText.slice(offset).trim();
        if (narration && answer) return { answer: answer, narration: narration };
      }
      offset += line.length + 1;
    }
    return { answer: fullText, narration: '' };
  }

  function renderMemdaCardHeader(titleText, timestamp, badgeText, kind, identityNode) {
    var header = document.createElement('div');
    header.className = 'memda-answer-card-header' + (kind ? ' ' + kind : '');
    if (identityNode) header.appendChild(identityNode);
    var title = document.createElement('span');
    title.className = 'memda-answer-card-title';
    title.textContent = titleText;
    header.appendChild(title);
    if (badgeText) {
      var badge = document.createElement('span');
      badge.className = 'memda-answer-card-badge';
      badge.textContent = badgeText;
      header.appendChild(badge);
    }
    if (timestamp) {
      var time = document.createElement('span');
      time.className = 'memda-answer-card-time';
      time.textContent = fmtTime(timestamp);
      time.title = String(timestamp);
      header.appendChild(time);
    }
    return header;
  }

  // Removed the synthesized "Final summary" cards
  // (renderMissingSummaryCard / renderCodingSummaryCard / its fallback) from the
  // top of a completed turn — the durable Activity card is the turn history now.
  // Review still renders the structured summary via message-renderer.js
  // (renderCodingSummaryHtml), untouched by this change (render-parity rule).

  // The identity ("Memda" + model, when it differs from the
  // session default) that used to live in the .memda-msg avatar row's header
  // folds into the answer card's own header instead — the card's existing
  // right-aligned time (renderMemdaCardHeader's timestamp param) already
  // covers the "time" part, so this only adds name + model.
  function renderMemdaAnswerIdentity(msg, sessionId) {
    var wrap = document.createElement('span');
    wrap.className = 'memda-answer-card-identity';
    var name = document.createElement('span');
    name.className = 'memda-answer-card-identity-name';
    name.textContent = 'Memda';
    wrap.appendChild(name);
    if (msg && msg.model) {
      var ws = sessionId ? getState(sessionId) : null;
      var sessionModel = ws && ws.selectedModel ? ws.selectedModel : '';
      if (!sessionModel || sessionModel !== msg.model) {
        var modelBadge = document.createElement('span');
        modelBadge.className = 'memda-msg-model';
        modelBadge.textContent = msg.model;
        modelBadge.title = sessionModel
          ? 'This message used a different model than the session default'
          : 'Model used for this message';
        wrap.appendChild(modelBadge);
      }
    }
    if (msg && msg.latency_ms) {
      var lat = document.createElement('span');
      lat.className = 'memda-msg-time';
      lat.textContent = fmtLatency(msg.latency_ms);
      wrap.appendChild(lat);
    }
    return wrap;
  }

  function renderFinalAnswerCard(answer, sessionId, timestamp, rawOnly, identityNode, leading, headerExtras) {
    var card = document.createElement('div');
    card.className = 'memda-answer-card memda-final-answer-card' + (rawOnly ? ' raw-response' : '');
    var header = renderMemdaCardHeader(rawOnly ? 'Final answer / raw response' : 'Final answer', timestamp, (headerExtras && headerExtras.badge) || '', 'answer', identityNode);
    if (headerExtras && headerExtras.meta) { var metaEl = document.createElement('span'); metaEl.className = 'memda-answer-card-meta'; metaEl.textContent = headerExtras.meta; var titleEl = header.querySelector('.memda-answer-card-title'); header.insertBefore(metaEl, titleEl ? titleEl.nextSibling : null); }
    if (!rawOnly && String(answer || '').trim()) {
      // Copy the raw markdown (not innerText) so pasting into an editor/issue
      // keeps headings, lists, and code fences intact.
      var copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'memda-answer-card-copy-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.title = 'Copy the answer as markdown';
      copyBtn.setAttribute('aria-label', 'Copy the answer as markdown');
      copyBtn.addEventListener('click', function(e) {
        e.preventDefault();
        e.stopPropagation();
        copyTextToClipboard(String(answer || '')).then(function() {
          setCopyButtonState(copyBtn, 'Copied');
        }).catch(function() {
          setCopyButtonState(copyBtn, 'Failed');
        });
      });
      var timeEl = header.querySelector('.memda-answer-card-time');
      header.insertBefore(copyBtn, timeEl || null);
    }
    card.appendChild(header);
    if (headerExtras && headerExtras.detail) { var detailEl = document.createElement('div'); detailEl.className = 'memda-turn-terminal-detail'; detailEl.textContent = headerExtras.detail; card.appendChild(detailEl); } if (leading) card.appendChild(leading);
    card.appendChild(renderMarkdownMessageBody(answer, sessionId, 'memda-final-answer-body'));
    var sharedPrimitives = window.CTM_AGENT_UI_FLAGS && window.CTM_AGENT_UI_FLAGS.sharedRenderer === false ? null : window.AgentUIPrimitives;
    if (sharedPrimitives && typeof sharedPrimitives.createFinalAnswer === 'function') {
      return sharedPrimitives.createFinalAnswer(answer, { contentNode: card, adoptContentNode: true });
    }
    return card;
  }

  function renderExternalActionAuditCard(note, sessionId, timestamp) {
    var card = document.createElement('div');
    card.className = 'memda-answer-card memda-external-action-audit-card';
    card.appendChild(renderMemdaCardHeader('Memda action audit', timestamp, 'Audit', 'audit'));
    card.appendChild(renderMarkdownMessageBody(note, sessionId, 'memda-external-action-audit-body'));
    return card;
  }

  function renderFinalNarrationDetails(narration, sessionId, timestamp) {
    var details = document.createElement('details');
    details.className = 'memda-final-narration memda-answer-card';
    var summary = document.createElement('summary');
    summary.appendChild(renderMemdaCardHeader('', timestamp, 'Collapsed', 'raw'));
    details.appendChild(summary);
    details.appendChild(renderMarkdownMessageBody(narration, sessionId, 'memda-final-narration-body'));
    return details;
  }

  // the optional 3rd `{ terminal }` arg
  // is the turn's/message's durable terminal record. When it says the turn
  // failed, the trailing assistant text is NEVER promoted to `answer` (a
  // "Final answer" card would lie about a run that stopped before delivering
  // one) — it always comes back as `narration` with `lastNarration: true`,
  // for the caller to render inside the ⛔ failed-turn panel
  // (renderFailedTurnNarrationPanel) instead of renderFinalAnswerCard. With
  // `terminal` omitted/non-failed this function is byte-identical to its
  // behavior (parity for completed turns).
  function projectAssistantResponseParts(msg, codingSummary, opts) {
    var terminal = opts && opts.terminal;
    var failedTerminal = !!(terminal && terminal.status === 'failed');
    var projectedParts = msg && msg.metadata && msg.metadata.memdaResponseParts;
    if (projectedParts && typeof projectedParts === 'object') {
      var projectedAnswer = String(projectedParts.answer || '');
      var projectedNarration = String(projectedParts.narration || '');
      if (failedTerminal && projectedAnswer) {
        projectedNarration = projectedNarration ? projectedAnswer + '\n\n' + projectedNarration : projectedAnswer;
        projectedAnswer = '';
      }
      return {
        answer: projectedAnswer,
        narration: projectedNarration,
        rawOnly: projectedParts.rawOnly === true,
        hasActivityEvidence: projectedParts.hasActivityEvidence === true,
        needsSummaryState: projectedParts.needsSummaryState === true,
        hasCodingSummary: projectedParts.hasCodingSummary === true || !!codingSummary,
        lastNarration: failedTerminal,
        summaryMissingReason: String(projectedParts.summaryMissingReason || '')
      };
    }
    var toolCalls = Array.isArray(msg && msg.toolCalls) ? msg.toolCalls : [];
    var hasActivityEvidence = !!(msg && msg.metadata && msg.metadata.activityLogged)
      || !!renderableToolCalls(toolCalls).length;
    var text = memdaMessageText(msg);
    var hasWorkNarration = looksLikeAgentWorkNarration(text);
    var shouldSplit = !!(msg && msg.role === 'assistant' && text.trim() && (hasActivityEvidence || hasWorkNarration || codingSummary));
    var split = splitMemdaStructuredFinalAnswer(text, shouldSplit); var _kr = sessionRuntimeHelpers().v2KindRenderer(msg); if (_kr === 'narration') return { answer: '', narration: text, rawOnly: false, hasActivityEvidence: hasActivityEvidence, needsSummaryState: true, hasCodingSummary: !!codingSummary, lastNarration: false, summaryMissingReason: '' }; // narration kinds render via renderFinalNarrationDetails, never a card
    var answer = (_kr && _kr !== 'answer') ? '' : split.answer;
    var narration = split.narration;
    var rawOnly = false;
    var lastNarration = false;
    if (failedTerminal && text.trim() && _kr !== 'answer') {
      // Promoting a split turn to the answer must never run on a failed turn —
      // a provider/orchestrator failure that cut a run off mid-narration is not
      // a delivered answer. Exempts a row DEFINITIVELY kind=assistant_final.
      narration = text;
      answer = '';
      lastNarration = true;
    } else if (!_kr || _kr === 'answer') {
      if (!narration && !answer && text.trim()) answer = text;
      if (!narration && hasWorkNarration && !isLikelyAnswerSectionHeading(String(answer).split('\n').find(function(line) { return String(line || '').trim(); }) || '')) {
        narration = text;
        answer = '';
        rawOnly = true;
      }
    }
    var needsSummaryState = !!(codingSummary || hasActivityEvidence || narration || hasWorkNarration);
    return {
      answer: answer,
      narration: narration,
      rawOnly: rawOnly,
      hasActivityEvidence: hasActivityEvidence,
      needsSummaryState: needsSummaryState,
      hasCodingSummary: !!codingSummary,
      lastNarration: lastNarration,
      summaryMissingReason: codingSummary
        ? ''
        : hasActivityEvidence
          ? 'activity_without_coding_summary'
          : hasWorkNarration || narration
            ? 'agent_work_narration_without_coding_summary'
            : ''
    };
  }

  function stampHistoryIdentity(node, message) {
    if (!node || !node.dataset) return;
    var identity = historyMessageIdentity(message);
    if (identity) node.dataset.memdaHistoryIdentity = identity;
  }

  // ---------- renderMessage ----------
  function renderMessage(container, msg, messageIndex, renderOptions) {
    var sessionId = '';
    if (container && container.id && container.id.indexOf('memda-messages-') === 0) {
      sessionId = container.id.slice('memda-messages-'.length);
    } else if (container && container.dataset && container.dataset.memdaSessionId) {
      sessionId = container.dataset.memdaSessionId;
    } else if (container && container.closest) {
      var sessionRoot = container.closest('[data-memda-session-id]');
      if (sessionRoot && sessionRoot.dataset) sessionId = sessionRoot.dataset.memdaSessionId || '';
    }
    if (msg && msg.liveActivity) {
      var liveMetadata = (msg && msg.metadata) || {};
      var livePanel = renderLiveActivity(msg.toolCalls || [], {
        completed: !!liveMetadata.completed || isCompletedTurnActivityMessage(msg),
        stopped: !!liveMetadata.stopped || !!liveMetadata.terminal,
        // metadata.terminal is the durable contract ({status,reason,
        // source,message,providerError,...}); read defensively (|| null) so
        // history predating that server change still renders (falls back to
        // legacyStopReason below — see terminalPresentation()).
        terminal: liveMetadata.terminal || null,
        legacyStopReason: liveMetadata.stopReason || '',
        summary: liveMetadata.activitySummary || '',
        timestamp: msg.timestamp || '',
        segments: liveMetadata.turnSegments || null,
        turnState: liveMetadata.turnState || null,
        segmentsDropped: liveMetadata.turnSegmentsDropped || 0,
        segmentsDroppedChars: liveMetadata.turnSegmentsDroppedChars || 0,
        sessionId: sessionId,
        messageIndex: messageIndex,
        codingSummary: liveMetadata.codingSummary || null,
        providerAttempts: liveMetadata.providerAttempts || []
      });
      if (livePanel) {
        _removeEmptyAndLoadingState(container);
        _maybeAppendDateDivider(container, msg);
        var thinkingNode = window.CTM_MEMDA_THINKING_BLOCKS === false ? null : sessionRuntimeHelpers().buildThinkingFragment(liveMetadata.turnSegments, { expanded: !!(renderOptions && renderOptions.isLatestPrompt), reasoningStateCopy: reasoningStateCopy, renderBody: function(text) { return renderMarkdownMessageBody(text, sessionId || '', 'memda-reasoning-block-body'); } }); if (thinkingNode) container.appendChild(thinkingNode);
        livePanel.dataset.memdaRole = msg.role || 'system';
        stampHistoryIdentity(livePanel, msg);
        if (!isCompletedTurnActivityMessage(msg) && sessionId) livePanel.id = 'memda-live-activity-' + sessionId;
        if (typeof messageIndex === 'number') livePanel.dataset.memdaMessageIndex = String(messageIndex);
        container.appendChild(livePanel);
        return;
      }
    }
    // Durable approval card (persisted permission_request part): render it as the
    // same card the live stream shows, so a reload keeps a pending approval
    // actionable (and an answered one shown as resolved).
    if (msg && msg.metadata && msg.metadata.permission && msg.metadata.permission.permId) {
      var histPermCard = renderPermissionCardForHistory(sessionId, msg.metadata.permission);
      if (!histPermCard) return;
      _removeEmptyAndLoadingState(container);
      _maybeAppendDateDivider(container, msg);
      stampHistoryIdentity(histPermCard, msg);
      if (typeof messageIndex === 'number') histPermCard.dataset.memdaMessageIndex = String(messageIndex);
      container.appendChild(histPermCard);
      return;
    }
    // Any time a real message lands, drop the empty/loading state.
    _removeEmptyAndLoadingState(container);
    _maybeAppendDateDivider(container, msg);

    if (msg && msg.metadata && msg.metadata.source === 'external-action-audit') {
      var auditCard = renderExternalActionAuditCard(msg.content || '', sessionId, msg.timestamp || '');
      auditCard.dataset.memdaRole = 'system';
      stampHistoryIdentity(auditCard, msg);
      if (typeof messageIndex === 'number') auditCard.dataset.memdaMessageIndex = String(messageIndex);
      container.appendChild(auditCard);
      return;
    }

    // An assistant answer rendered inside a turn's responses body
    // shares the activity cards' left edge — no avatar column. (Only role
    // that can land in that container; the prompt itself renders into a
    // sibling .memda-turn-prompt container via the avatar-row path below.)
    var isTurnAnswer = msg.role === 'assistant'
      && !!(container && container.classList && container.classList.contains('memda-turn-response-body')); var _kindR = sessionRuntimeHelpers().v2KindRenderer(msg); if (isTurnAnswer && (_kindR === 'turn-reasoning' || _kindR === 'turn-terminal')) return; if (isTurnAnswer && _kindR && _kindR !== 'answer' && _kindR !== 'narration') { sessionRuntimeHelpers().renderKindFallbackNote(container, msg, memdaMessageText, { stamp: stampHistoryIdentity }); return; }
    if (isTurnAnswer) {
      renderTurnAnswerMessage(container, msg, messageIndex, sessionId, renderOptions);
      return;
    }

    var el = document.createElement('div');
    el.className = 'memda-msg';
    var sharedPrimitives = window.CTM_AGENT_UI_FLAGS && window.CTM_AGENT_UI_FLAGS.sharedRenderer === false ? null : window.AgentUIPrimitives;
    if (sharedPrimitives && typeof sharedPrimitives.createTurn === 'function') {
      el = sharedPrimitives.createTurn({
        id: msg.uuid || msg.id || '', role: msg.role || '', status: msg.status || 'completed'
      }, { contentNode: el });
    }
    el.dataset.memdaRole = msg.role || '';
    stampHistoryIdentity(el, msg);
    if (typeof messageIndex === 'number') el.dataset.memdaMessageIndex = String(messageIndex);
    if (Number.isFinite(Number(msg.historyIndex))) el.dataset.memdaHistoryIndex = String(Number(msg.historyIndex));

    var avatar = document.createElement('div');
    avatar.className = 'memda-msg-avatar ' + (msg.role === 'user' ? 'user' : 'assistant');
    avatar.textContent = msg.role === 'user' ? 'U' : 'M';
    el.appendChild(avatar);

    var body = document.createElement('div');
    body.style.flex = '1';
    body.style.minWidth = '0';

    // Header row
    var hdr = document.createElement('div');
    hdr.className = 'memda-msg-header';

    var name = document.createElement('span');
    name.className = 'memda-msg-name';
    name.textContent = msg.role === 'user' ? 'You' : 'Memda';
    hdr.appendChild(name);

    var time = document.createElement('span');
    time.className = 'memda-msg-time';
    var messageTimestamp = msg.timestamp || Date.now();
    time.textContent = fmtTime(messageTimestamp);
    time.title = String(messageTimestamp);
    hdr.appendChild(time);

    if (msg.role === 'assistant' && msg.model) {
      // Only render the per-message model chip when the model differs from
      // the session-selected model — header already shows the default. Avoids
      // repeating the model name on every message.
      var ws2 = sessionId ? getState(sessionId) : null;
      var sessionModel = ws2 && ws2.selectedModel ? ws2.selectedModel : '';
      var differs = !sessionModel || sessionModel !== msg.model;
      if (differs) {
        var modelBadge = document.createElement('span');
        modelBadge.className = 'memda-msg-model';
        modelBadge.textContent = msg.model;
        modelBadge.title = sessionModel
          ? 'This message used a different model than the session default'
          : 'Model used for this message';
        hdr.appendChild(modelBadge);
      }
    }

    if (msg.role === 'assistant' && msg.latency_ms) {
      var lat = document.createElement('span');
      lat.className = 'memda-msg-time';
      lat.textContent = fmtLatency(msg.latency_ms);
      hdr.appendChild(lat);
    }

    if (msg.role === 'user' && sessionId && typeof messageIndex === 'number') {
      hdr.appendChild(renderUserMessageActions(sessionId, messageIndex));
    }

    body.appendChild(hdr);

    var messagePurgeUi = msg.role === 'user' && sessionId
      ? promptPurgeUiState(getState(sessionId), promptPurgeSourceId(msg))
      : null;
    if (messagePurgeUi && messagePurgeUi.deleting) {
      var deleting = document.createElement('div');
      deleting.className = 'memda-prompt-purge-progress';
      deleting.setAttribute('role', 'status');
      deleting.setAttribute('aria-live', 'polite');
      deleting.setAttribute('aria-atomic', 'true');
      deleting.textContent = messagePurgeUi.blocked
        ? 'Deletion paused. ' + (messagePurgeUi.blockedReason || 'CTM will retry automatically.')
        : 'Deleting everywhere…';
      body.appendChild(deleting);
      el.appendChild(body);
      container.appendChild(el);
      return;
    }

    if (msg.attachments && msg.attachments.length) {
      body.appendChild(renderAttachmentStrip(sessionId, msg.attachments, false, { context: 'message' }));
    }

    var wsForEdit = sessionId ? getState(sessionId) : null;
    if (msg.role === 'user' && wsForEdit && wsForEdit.editingMessageIndex === messageIndex) {
      body.appendChild(renderUserEditForm(sessionId, messageIndex, msg));
      el.appendChild(body);
      container.appendChild(el);
      return;
    }

    var canonicalProjectionCard = renderCanonicalProjectionCard(sessionId, msg);
    if (canonicalProjectionCard) {
      body.appendChild(canonicalProjectionCard);
    } else if (msg.role === 'assistant') {
      // Fallback path (no turn context) — the avatar row's own header already
      // carries the "Memda · time · model" identity above, so the card
      // header does NOT get a duplicate identityNode here (that's only for
      // the avatar-less turn-answer path in renderTurnAnswerMessage).
      var _codingSummaryFallback = msg.codingSummary || (msg.metadata && msg.metadata.codingSummary) || null;
      var _terminalFallback = (msg.metadata && msg.metadata.terminal) || null;
      var responseParts = projectAssistantResponseParts(msg, _codingSummaryFallback, { terminal: _terminalFallback });
      if (responseParts.answer) {
        body.appendChild(renderFinalAnswerCard(responseParts.answer, sessionId, msg.timestamp || '', false, null));
      } else if (responseParts.lastNarration && _terminalFallback && _terminalFallback.status === 'failed') {
        body.appendChild(renderFailedTurnNarrationPanel(responseParts.narration, _terminalFallback, sessionId, msg.timestamp || ''));
      }
      if (responseParts.narration && !responseParts.lastNarration && !msg.metadata?.suppressFinalNarration) body.appendChild(renderFinalNarrationDetails(responseParts.narration, sessionId, msg.timestamp || ''));
      var attemptControls = renderAttemptControls(sessionId, msg);
      if (attemptControls) body.appendChild(attemptControls);
    } else {
      body.appendChild(renderMarkdownMessageBody(msg.content || '', sessionId, ''));
      var failedAttemptControls = renderAttemptControls(sessionId, msg);
      if (failedAttemptControls) body.appendChild(failedAttemptControls);
    }

    // Completed activity belongs after the answer, not before it. Reloaded Memda
    // sessions now get a separate durable activity-log row; for live in-memory
    // messages without that row, keep this collapsed fallback after the prose.
    var hasSeparateActivityLog = !!(msg.metadata && msg.metadata.activityLogged);
    var renderedToolCalls = renderableToolCalls(msg.toolCalls || []);
    if (!hasSeparateActivityLog && renderedToolCalls.length) {
      body.appendChild(renderToolGroup(renderedToolCalls));
    }

    el.appendChild(body);
    container.appendChild(el);
  }

  // Renders a coding-turn's assistant answer directly
  // into the responses body — no avatar column, so the answer card shares
  // the activity cards' left edge — and no synthesized
  // "Final summary" card (renderCodingSummaryCard/renderMissingSummaryCard)
  // competing with the Final answer at the top of a completed turn. The
  // durable Activity card (rendered separately via the liveActivity branch
  // above, from the persisted completedActivity message) is the turn's
  // history now; this only renders the answer/narration/attachments/and a
  // live-only tool-group fallback for messages without a separate activity row.
  function renderTurnAnswerMessage(container, msg, messageIndex, sessionId, renderOptions) {
    var wrap = document.createElement('div');
    wrap.className = 'memda-turn-answer';
    wrap.dataset.memdaRole = msg.role || '';
    stampHistoryIdentity(wrap, msg);
    if (typeof messageIndex === 'number') wrap.dataset.memdaMessageIndex = String(messageIndex);
    if (Number.isFinite(Number(msg.historyIndex))) wrap.dataset.memdaHistoryIndex = String(Number(msg.historyIndex));

    if (msg.attachments && msg.attachments.length) {
      wrap.appendChild(renderAttachmentStrip(sessionId, msg.attachments, false, { context: 'message' }));
    }

    var _codingSummary = msg.codingSummary || (msg.metadata && msg.metadata.codingSummary) || null;
    var _terminal = (msg.metadata && msg.metadata.terminal) || (renderOptions && renderOptions.turnTerminal) || null;
    var responseParts = projectAssistantResponseParts(msg, _codingSummary, { terminal: _terminal });
    var identityNode = renderMemdaAnswerIdentity(msg, sessionId);
    var _thinking = (renderOptions && renderOptions.turnThinking) || null, _headerExtras = { meta: (renderOptions && renderOptions.thinkingHidden) ? 'thinking hidden' : '', badge: (_terminal && _terminal.status && _terminal.status !== 'completed') ? _terminal.status : '', detail: (_terminal && _terminal.status && _terminal.status !== 'completed') ? (_terminal.message || '') : '' };

    if (msg.metadata && msg.metadata.partial) {
      var presentation = partialNarrationPresentation(msg);
      var narration = document.createElement('div');
      narration.className = 'memda-turn-narration' + (presentation.compact ? ' compact' : ' substantive');
      narration.appendChild(renderMarkdownMessageBody(presentation.text, sessionId, 'memda-turn-narration-body'));
      wrap.appendChild(narration);
      if (wrap.childNodes.length) container.appendChild(wrap);
      return;
    }

    // `finalAnswerAuthor === 'harness'` on a failed turn takes the
    // same treatment as any other failed-turn trailing text — responseParts
    // never carries an `answer` for a failed terminal (see
    // projectAssistantResponseParts), so this is really just "answer" vs.
    // "lastNarration" on the SAME responseParts the fallback path above uses.
    if (responseParts.answer) {
      wrap.appendChild(renderFinalAnswerCard(responseParts.answer, sessionId, msg.timestamp || '', false, identityNode, _thinking, _headerExtras));
    } else if (responseParts.lastNarration && _terminal && _terminal.status === 'failed') {
      wrap.appendChild(renderFailedTurnNarrationPanel(responseParts.narration, _terminal, sessionId, msg.timestamp || '', _thinking));
    }
    if (responseParts.narration && !responseParts.lastNarration && !msg.metadata?.suppressFinalNarration) wrap.appendChild(renderFinalNarrationDetails(responseParts.narration, sessionId, msg.timestamp || ''));
    var attemptControls = renderAttemptControls(sessionId, msg);
    if (attemptControls) wrap.appendChild(attemptControls);

    var hasSeparateActivityLog = !!(msg.metadata && msg.metadata.activityLogged);
    var renderedToolCalls = renderableToolCalls(msg.toolCalls || []);
    if (!hasSeparateActivityLog && renderedToolCalls.length) {
      wrap.appendChild(renderToolGroup(renderedToolCalls));
    }

    if (wrap.childNodes.length) container.appendChild(wrap);
  }

  // ---------- renderToolCard ----------
  function renderToolCard(tc) {
    var MRg = (typeof window !== 'undefined' && window.MR)
      || (typeof globalThis !== 'undefined' && globalThis.MR) || null;
    var sharedPrimitives = window.AgentUIPrimitives;
    if (!MRg || typeof MRg.renderConversationEvent !== 'function' || typeof MRg.toolConversationEventFromTc !== 'function'
        || !sharedPrimitives || typeof sharedPrimitives.createTool !== 'function') {
      throw new Error('Shared agent tool renderer is unavailable');
    }
    var event = MRg.toolConversationEventFromTc(tc);
    if (!event) throw new Error('Shared message renderer returned no tool event');
    var node = sharedPrimitives.createTool({
      id: tc && tc.id,
      name: tc && (tc.name || tc.tool),
      status: tc && tc.status,
    }, { document: document, renderer: MRg, event: event });
    if (!node) throw new Error('Shared message renderer returned no tool card');
    if (tc && tc.id) node.setAttribute('data-tool-call-id', tc.id);
    return node;
  }

  function displayToolName(name) {
    if (name === 'skill_loaded') return 'skill';
    if (name === 'memda_service') return 'Memda';
    if (name === 'think') return 'Thought';
    return name || '';
  }

  function hasRenderableArgs(args) {
    if (args == null) return false;
    if (typeof args === 'string') return args.trim().length > 0;
    if (typeof args === 'number' || typeof args === 'boolean') return true;
    if (Array.isArray(args)) return args.length > 0;
    if (typeof args !== 'object') return false;
    var keys = Object.keys(args);
    for (var i = 0; i < keys.length; i++) {
      var v = args[keys[i]];
      if (v == null) continue;
      if (typeof v === 'string' && v.trim()) return true;
      if (typeof v === 'number' || typeof v === 'boolean') return true;
      if (Array.isArray(v) && v.length) return true;
      if (typeof v === 'object' && Object.keys(v).length) return true;
    }
    return false;
  }

  function toolPreviewText(tc) {
    if (!tc) return '';
    var toolName = tc.name || tc.tool || '';
    var args = tc.args != null ? tc.args : tc.input;
    var argPreview = args ? summarizeArgs(args, toolName) : '';
    if (argPreview) return argPreview;
    if (tc.summary) return String(tc.summary);
    if (tc.result_summary) return String(tc.result_summary);
    if (typeof tc.output === 'string' && tc.output.trim()) {
      var out = tc.output.trim().split('\n')[0];
      return out.length > 80 ? out.slice(0, 80) + '…' : out;
    }
    return '';
  }

  function toolPrimaryLabel(toolName) {
    var name = String(toolName || '').toLowerCase();
    if (name === 'run_shell' || name === 'shell' || name === 'bash') return 'Command';
    if (name === 'browser_screenshot') return 'URL';
    if (name === 'read_file' || name === 'read' || name === 'cat') return 'Path';
    if (name === 'glob') return 'Pattern';
    if (name === 'grep_files' || name === 'grep') return 'Search';
    if (name === 'think') return 'Thought';
    return 'Input';
  }

  function fullScalarText(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return '';
  }

  function toolPrimaryText(tc) {
    if (!tc) return '';
    var toolName = String(tc.name || tc.tool || '').toLowerCase();
    var args = tc.args != null ? tc.args : tc.input;
    if (args == null) return '';
    if (typeof args === 'string' || typeof args === 'number' || typeof args === 'boolean') return String(args);
    if (typeof args !== 'object') return '';
    try {
      if (toolName === 'run_shell' || toolName === 'shell' || toolName === 'bash') {
        if (args.command) return String(args.command);
        if (Array.isArray(args.cmd)) return args.cmd.join(' ');
      }
      if (toolName === 'browser_screenshot') {
        return fullScalarText(args.url || args.href || args.target);
      }
      if (toolName === 'read_file' || toolName === 'read' || toolName === 'cat') {
        return fullScalarText(args.path || args.file_path);
      }
      if (toolName === 'glob') {
        return fullScalarText(args.pattern || args.path);
      }
      if (toolName === 'grep_files' || toolName === 'grep') {
        var p = fullScalarText(args.pattern || args.query);
        var loc = fullScalarText(args.path || args.glob);
        if (p && loc) return '"' + p + '" in ' + loc;
        return p || loc;
      }
      if (toolName === 'edit_file' || toolName === 'write_file' || toolName === 'edit' || toolName === 'write') {
        return fullScalarText(args.path || args.file_path);
      }
      if (toolName === 'list_directory' || toolName === 'ls') {
        return fullScalarText(args.path);
      }
      if (toolName === 'think') {
        return fullScalarText(args.thought || args.text);
      }
      if (toolName === 'search_memories') {
        return fullScalarText(args.query);
      }
    } catch (_) {
      return '';
    }
    return '';
  }

  function formatToolArgs(args) {
    if (args == null) return '';
    if (typeof args === 'string') return args;
    if (typeof args === 'number' || typeof args === 'boolean') return String(args);
    try {
      return JSON.stringify(args, null, 2);
    } catch (_) {
      return String(args || '');
    }
  }

  function appendToolDetailSection(parent, labelText, value, opts) {
    var text = value == null ? '' : String(value);
    if (!text.trim()) return null;
    opts = opts || {};
    var section = document.createElement('div');
    section.className = 'memda-tool-detail-section';

    var label = document.createElement('div');
    label.className = 'memda-tool-detail-label';
    label.textContent = labelText;
    section.appendChild(label);

    var pre = document.createElement('pre');
    pre.className = 'memda-tool-detail-pre' + (opts.output ? ' output' : '');
    pre.textContent = opts.output ? _formatToolOutput(text) : text;
    section.appendChild(pre);

    parent.appendChild(section);
    return section;
  }

  function renderToolDetail(tc) {
    var detail = document.createElement('div');
    detail.className = 'memda-tool-detail';

    var meta = document.createElement('div');
    meta.className = 'memda-tool-detail-meta';

    var statusChip = document.createElement('span');
    statusChip.className = 'memda-tool-detail-chip ' + (tc && tc.status ? tc.status : 'working');
    statusChip.textContent = tc && tc.status === 'error' ? 'Failed'
      : (tc && tc.status === 'awaiting_permission' ? 'Awaiting approval'
        : (tc && tc.status === 'interrupted' ? 'Interrupted'
          : (tc && tc.status === 'stopped' ? 'Stopped'
            : (tc && tc.status === 'done' ? 'Done' : 'Running'))));
    meta.appendChild(statusChip);

    var name = tc && (tc.name || tc.tool) ? displayToolName(tc.name || tc.tool) : '';
    if (name) {
      var nameChip = document.createElement('span');
      nameChip.className = 'memda-tool-detail-chip name';
      nameChip.textContent = name;
      meta.appendChild(nameChip);
    }

    var duration = _extractDurationLabel(tc);
    if (duration) {
      var durationChip = document.createElement('span');
      durationChip.className = 'memda-tool-detail-chip';
      durationChip.textContent = duration;
      meta.appendChild(durationChip);
    }
    detail.appendChild(meta);

    var summaryText = (tc && (tc.summary || tc.result_summary)) || '';
    if (summaryText) {
      var summary = document.createElement('div');
      summary.className = 'memda-tool-detail-summary';
      summary.textContent = summaryText;
      detail.appendChild(summary);
    }

    var toolName = tc && (tc.name || tc.tool) || '';
    var primary = toolPrimaryText(tc);
    appendToolDetailSection(detail, toolPrimaryLabel(toolName), primary);

    var args = tc ? (tc.args != null ? tc.args : tc.input) : null;
    var argsText = formatToolArgs(args);
    if (argsText && argsText !== primary) appendToolDetailSection(detail, 'Arguments', argsText);

    var output = tc && (tc.output || tc.result || tc.error);
    var outputSection = appendToolDetailSection(detail, tc && tc.status === 'error' ? 'Error' : 'Output', output, { output: true });
    // tc._outputFull is only set when _applyStreamClampToToolCall
    // clamped this tool's output for the live render path. The full text was
    // never dropped — this button renders it through the SAME _formatToolOutput
    // transform, just explicitly user-initiated instead of on every stream delta.
    if (outputSection && tc && tc._outputFull) {
      var expandBtn = document.createElement('button');
      expandBtn.type = 'button';
      expandBtn.className = 'md-task-message-toggle memda-tool-detail-expand-btn';
      var expandKb = window.StreamGuards && typeof window.StreamGuards.formatBytes === 'function'
        ? window.StreamGuards.formatBytes(tc._outputOriginalBytes || tc._outputFull.length)
        : Math.round((tc._outputOriginalBytes || tc._outputFull.length) / 1024) + ' KB';
      expandBtn.textContent = 'Show full output (' + expandKb + ')';
      expandBtn.addEventListener('click', function() {
        var pre = outputSection.querySelector('pre');
        if (pre) pre.textContent = _formatToolOutput(tc._outputFull);
        expandBtn.remove();
      });
      outputSection.appendChild(expandBtn);
    }

    if (!detail.querySelector('.memda-tool-detail-section') && !summaryText) {
      var empty = document.createElement('div');
      empty.className = 'memda-tool-detail-empty';
      empty.textContent = 'No detailed payload was recorded for this activity.';
      detail.appendChild(empty);
    }

    addCopyButtonsToBlocks(detail);
    return detail;
  }

  function isRenderableToolCall(tc) {
    if (!tc) return false;
    var toolName = tc.name || tc.tool || '';
    var displayName = displayToolName(toolName);
    var preview = toolPreviewText(tc);
    var hasSpecificName = !!(displayName && displayName !== 'tool');
    return hasSpecificName || !!preview || hasRenderableArgs(tc.args) || hasRenderableArgs(tc.input);
  }

  function renderableToolCalls(toolCalls) {
    if (!Array.isArray(toolCalls)) return [];
    return toolCalls.filter(isRenderableToolCall);
  }

  function hasSpecificRenderableToolCall(toolCalls) {
    var visible = renderableToolCalls(toolCalls);
    for (var i = 0; i < visible.length; i++) {
      var name = displayToolName(visible[i].name || visible[i].tool || '');
      if (name && name !== 'tool') return true;
    }
    return false;
  }

  function toolStatusLabel(tc) {
    if (tc && tc.status === 'awaiting_permission') return 'Awaiting approval';
    if (tc && tc.status === 'interrupted') return 'Interrupted';
    if (tc && tc.status === 'stopped') return 'Stopped';
    if (!tc || tc.status === 'working' || !tc.status) return 'Running';
    // "Failed" (not "Error") — matches the "Run failed" card language.
    if (tc.status === 'error') return 'Failed';
    return _extractDurationLabel(tc) || 'Done';
  }

  function liveActivitySummary(visible) {
    if (!visible.length) return '';
    var current = null;
    for (var i = visible.length - 1; i >= 0; i--) {
      var st = visible[i].status;
      if (!st || st === 'working' || st === 'awaiting_permission') {
        current = visible[i];
        break;
      }
    }
    if (!current) current = visible[visible.length - 1];
    var name = displayToolName(current.name || current.tool || 'tool') || 'activity';
    var preview = toolPreviewText(current);
    var prefix = current.status === 'awaiting_permission' ? 'Awaiting approval for'
      : (current.status === 'error' ? 'Needs attention'
        : (current.status === 'interrupted' ? 'Interrupted at'
          : (current.status === 'stopped' ? 'Stopped at'
            : (!current.status || current.status === 'working' ? 'Running' : 'Last'))));
    return prefix + ' ' + name + (preview ? ': ' + preview : '');
  }

  // ---------- ordered turn segments (narration / reasoning / tool) ----------
  // The server fold preserves the turn's interleaved order in
  // metadata.turnSegments (memda-ctm-history.js); live turns build the same
  // shape on ws._currentAssistant.segments from text_delta / reasoning_delta /
  // tool_call progress events. The activity panel replays them in place, so a
  // turn reads narration → tools → narration instead of a bare tool list.
  function isThinkToolCall(tc) {
    return !!(tc && (tc.name === 'think' || tc.tool === 'think'));
  }

  // Build one canonical operational run (same ownership contract Review and live Conversation use).
  function buildSegmentedActivityEntries(segments, visibleCalls, options) {
    var consumed = [];
    var entries = [];
    var claimTool = function(segment) {
      var i;
      if (segment.toolCallId) {
        for (i = 0; i < visibleCalls.length; i++) {
          if (!consumed[i] && visibleCalls[i].id === segment.toolCallId) { consumed[i] = true; return visibleCalls[i]; }
        }
      }
      for (i = 0; i < visibleCalls.length; i++) {
        if (!consumed[i] && !isThinkToolCall(visibleCalls[i])) { consumed[i] = true; return visibleCalls[i]; }
      }
      return null;
    };
    var addTool = function(tool, sourceIndex) {
      if (!tool) return;
      entries.push({
        kind: 'tool',
        id: tool.id || '',
        label: tool.name || tool.tool || 'Tool',
        status: tool.status || 'working',
        startAt: tool.startedAt || tool.started_at || tool.timestamp || '',
        endAt: tool.completedAt || tool.completed_at || tool.finishedAt || '',
        durationMs: tool.duration_ms != null ? tool.duration_ms : tool.durationMs,
        sourceToolIndex: sourceIndex,
      });
    };
    var segmentsHavePrimary = segments.some(function(segment) {
      return segment && (segment.kind === 'reasoning' || segment.kind === 'narration')
        && (String(segment.text || '').trim() || reasoningStateCopy(segment));
    });
    if (!segmentsHavePrimary) {
      for (var thinkingIndex = 0; thinkingIndex < visibleCalls.length; thinkingIndex++) {
        if (isThinkToolCall(visibleCalls[thinkingIndex])) {
          consumed[thinkingIndex] = true;
          // No summary text means there is nothing to read: a "Reasoning" card
          // whose only content is "Memda is thinking" is worse than no card.
          if (!String(visibleCalls[thinkingIndex].summary || '').trim()) break;
          entries.push({
            kind: 'reasoning', label: 'Reasoning',
            text: visibleCalls[thinkingIndex].summary,
            startAt: visibleCalls[thinkingIndex].startedAt || visibleCalls[thinkingIndex].timestamp || '',
            status: visibleCalls[thinkingIndex].status || 'working',
            sourceToolIndex: thinkingIndex,
          });
          break;
        }
      }
    }
    for (var s = 0; s < segments.length; s++) {
      var segment = segments[s] || {};
      if (segment.kind === 'narration' && String(segment.text || '').trim()) {
        entries.push({
          kind: 'progress', label: '', text: String(segment.text),
          startAt: segment.timestamp || '', sourceSegmentIndex: s,
        });
      } else if (segment.kind === 'reasoning' && !(options && options.excludeReasoning) && String(segment.text || '').trim()) {
        entries.push({
          kind: 'reasoning', label: reasoningSegmentLabel(segment, false), text: String(segment.text),
          startAt: segment.timestamp || '', sourceSegmentIndex: s,
        });
      } else if (!(options && options.excludeReasoning) && (segment.kind === 'reasoning_state'
          || (segment.kind === 'reasoning' && reasoningStateCopy(segment)))) {
        var stateCopy = reasoningStateCopy(segment);
        if (stateCopy) entries.push({
          kind: 'reasoning', label: 'Reasoning', text: stateCopy,
          startAt: segment.timestamp || '', sourceSegmentIndex: s,
        });
      } else if (segment.kind === 'tool') {
        var claimed = claimTool(segment);
        if (claimed) addTool(claimed, visibleCalls.indexOf(claimed));
      }
    }
    for (var r = 0; r < visibleCalls.length; r++) {
      if (consumed[r]) continue;
      if (isThinkToolCall(visibleCalls[r])) {
        consumed[r] = true;
        continue;
      }
      addTool(visibleCalls[r], r);
    }
    return entries;
  }

  function appendSegmentedActivityItems(list, segments, visibleCalls, options) {
    options = options || {};
    var Steps = window.CTMTurnSteps;
    var MRg = window.MR;
    var entries = buildSegmentedActivityEntries(segments || [], visibleCalls || [], options);
    if (!Steps || !MRg || typeof MRg._cardElFromHtml !== 'function') {
      for (var fallbackIndex = 0; fallbackIndex < visibleCalls.length; fallbackIndex++) {
        list.appendChild(renderLiveActivityItem(visibleCalls[fallbackIndex]));
      }
      return;
    }
    if (!options.completed && !options.stopped) {
      for (var liveIndex = entries.length - 1; liveIndex >= 0; liveIndex--) {
        if (entries[liveIndex].kind === 'reasoning' || entries[liveIndex].kind === 'progress') {
          entries[liveIndex].status = 'working';
          break;
        }
      }
    }
    var model = Steps.normalizeRun(entries, {
      roleLabel: 'Memda',
      nowMs: Date.now(),
      turnEndAt: options.completed || options.stopped ? options.timestamp : null,
    });
    if (!model.cards.length) return;
    var html = Steps.renderGroupHtml(model, {
      roleLabel: 'Memda',
      renderReasoning: function(card) {
        return '<div class="agent-step-body-slot" data-segment-index="'
          + String(card.sourceSegmentIndex == null ? '' : card.sourceSegmentIndex)
          + '" data-step-kind="' + escHtml(card.kind || '')
          + '" data-fallback-text="' + escHtml(card.text || '') + '"></div>';
      },
      renderTool: function(tool) {
        return '<div class="agent-step-tool-slot" data-tool-index="'
          + String(tool.sourceToolIndex == null ? '' : tool.sourceToolIndex) + '"></div>';
      },
    });
    var group = MRg._cardElFromHtml(html);
    if (!group) return;
    var bodySlots = group.querySelectorAll('.agent-step-body-slot');
    for (var bodyIndex = 0; bodyIndex < bodySlots.length; bodyIndex++) {
      var bodySlot = bodySlots[bodyIndex];
      var segmentIndexAttr = bodySlot.getAttribute('data-segment-index');
      var segmentIndex = segmentIndexAttr === '' ? null : Number(segmentIndexAttr);
      var sourceSegment = Number.isInteger(segmentIndex) ? segments[segmentIndex] : null;
      var text = sourceSegment && sourceSegment.text
        ? sourceSegment.text
        : (bodySlot.getAttribute('data-fallback-text') || '');
      var body = renderMarkdownMessageBody(
        text,
        options.sessionId || '',
        bodySlot.getAttribute('data-step-kind') === 'reasoning'
          ? 'memda-activity-reasoning-body'
          : 'memda-activity-narration-body'
      );
      bodySlot.replaceWith(body);
    }
    var toolSlots = group.querySelectorAll('.agent-step-tool-slot');
    for (var toolIndex = 0; toolIndex < toolSlots.length; toolIndex++) {
      var toolSlot = toolSlots[toolIndex];
      var sourceToolIndexAttr = toolSlot.getAttribute('data-tool-index');
      var sourceToolIndex = sourceToolIndexAttr === '' ? null : Number(sourceToolIndexAttr);
      var sourceTool = Number.isInteger(sourceToolIndex) ? visibleCalls[sourceToolIndex] : null;
      if (!sourceTool) continue;
      var item = renderLiveActivityItem(sourceTool);
      // Expanded only while the call still needs attention; a finished call's
      // args/output stay one click away so an expanded group is scannable.
      var toolStatus = String(sourceTool.status || 'working');
      item.open = toolStatus === 'working' || toolStatus === 'awaiting_permission'
        || toolStatus === 'error' || toolStatus === 'interrupted';
      item.classList.add('agent-step-tool-detail');
      toolSlot.replaceWith(item);
    }
    list.appendChild(group);
  }

  function activityChangedFileCount(codingSummary) {
    var files = codingSummary && Array.isArray(codingSummary.changedFiles) ? codingSummary.changedFiles : [];
    return files.length;
  }

  // Folds coding_summary facts into the Activity card instead of a
  // separate synthesized card — so a turn whose only durable evidence IS a
  // coding_summary (no recorded toolCalls, e.g. a server-projected turn)
  // still needs an Activity card to carry the "N file changed" / cwd facts,
  // or that data silently disappears with the old summary card.
  function codingSummaryHasFacts(codingSummary) {
    return !!(codingSummary && (activityChangedFileCount(codingSummary) || codingSummary.cwd));
  }

  function activityHeaderCopy(toolCalls, options) {
    options = options || {};
    var count = dedupeActivityToolCalls(renderableToolCalls(toolCalls || [])).length;
    var files = activityChangedFileCount(options.codingSummary);
    var parts = [count + (count === 1 ? ' step' : ' steps')];
    if (files) parts.push(files + (files === 1 ? ' file' : ' files'));
    if (!options.completed && !options.stopped) {
      var summary = options.summary || liveActivitySummary(toolCalls || []);
      parts.push('Running' + (summary ? ' ' + summary : ''));
    } else {
      var times = [];
      (toolCalls || []).forEach(function(call) {
        [call && (call.startedAt || call.timestamp), call && (call.completedAt || call.completed_at)].forEach(function(value) {
          var parsed = typeof value === 'number' ? value : Date.parse(value || '');
          if (Number.isFinite(parsed)) times.push(parsed);
        });
      });
      var end = typeof options.timestamp === 'number' ? options.timestamp : Date.parse(options.timestamp || '');
      if (Number.isFinite(end)) times.push(end);
      if (times.length > 1) {
        var durationMs = Math.max.apply(Math, times) - Math.min.apply(Math, times);
        var Steps = window.CTMTurnSteps;
        if (Steps && typeof Steps.formatDuration === 'function') parts.push(Steps.formatDuration(durationMs));
      }
    }
    return parts.join(' · ');
  }

  function providerAttemptClasses(providerAttempts) {
    var attempts = Array.isArray(providerAttempts) ? providerAttempts : [];
    var classes = [];
    var byKey = Object.create(null);
    for (var i = 0; i < attempts.length; i++) {
      var attempt = attempts[i] || {};
      var providerError = attempt.providerError || {};
      var channel = String(providerError.channel || providerError.type || providerError.channelCode || providerError.code || '').trim();
      var status = String(providerError.status || providerError.httpStatus || '').trim();
      var code = String(providerError.channelCode || providerError.code || '').trim();
      // Raw provider text can contain prompts, URLs, credentials, or customer
      // data. It is not a stable class and must never become a grouping key.
      var messageClass = channel || status || code ? '' : 'unclassified';
      var key = [channel, status, code, messageClass].join('\0');
      var item = byKey[key];
      if (!item) {
        item = {
          channel: channel,
          status: status,
          code: code,
          messageClass: messageClass,
          count: 0,
          firstAttempt: Number(attempt.attempt || i + 1) || i + 1,
          lastAttempt: Number(attempt.attempt || i + 1) || i + 1,
        };
        byKey[key] = item;
        classes.push(item);
      }
      item.count += 1;
      item.lastAttempt = Number(attempt.attempt || i + 1) || i + 1;
    }
    return classes.slice(0, 8);
  }

  function providerAttemptClassLabel(item) {
    var parts = [];
    if (item.channel) parts.push(item.channel);
    if (item.status) parts.push(item.status);
    if (item.code && item.code !== item.channel) parts.push(item.code);
    if (!parts.length && item.messageClass) parts.push(item.messageClass);
    return (item.count > 1 ? item.count + '× ' : '') + (parts.join(' · ') || 'Provider attempt failed');
  }

  function providerAttemptSummary(attemptCount, classes) {
    var classCount = Array.isArray(classes) ? classes.length : 0;
    var count = Number(attemptCount || 0);
    return count + (count === 1 ? ' attempt' : ' attempts')
      + (classCount ? ' · ' + classCount + (classCount === 1 ? ' error type' : ' error types') : '');
  }

  function renderLiveActivity(toolCalls, options) {
    options = options || {}; options.excludeReasoning = window.CTM_MEMDA_THINKING_BLOCKS !== false;
    var visible = renderableToolCalls(toolCalls);
    var providerAttempts = Array.isArray(options.providerAttempts) ? options.providerAttempts : [];
    var segments = Array.isArray(options.segments) ? options.segments : null;
    var hasSegmentContent = !!(segments && segments.some(function(segment) {
      return segment && (((segment.kind === 'narration' || segment.kind === 'reasoning') && String(segment.text || '').trim())
        || ((segment.kind === 'reasoning' || segment.kind === 'reasoning_state') && reasoningStateCopy(segment)));
    }));
    if (!visible.length && !hasSegmentContent && !codingSummaryHasFacts(options.codingSummary)
        && !providerAttempts.length && !options.terminal && !options.turnState) return null;

    // A completed/stopped turn's activity is durable history, not
    // something that needs to be open by default — render it as a collapsed
    // <details>/<summary> (header: "Activity · N steps · N file changed")
    // that expands to the exact step cards shown while the turn ran. The
    // live in-progress panel (streaming) is unaffected — stays an always-open
    // <div> so the user watches it work in real time.
    var isDone = !!(options.completed || options.stopped);
    // a truthful terminal record (or, for history, the
    // legacy 2-bucket stopReason) turns a bare "stopped" card into a
    // color-coded, plain-words interruption card with a mandatory "Nothing
    // is running now." line — see terminalPresentation().
    var terminalInfo = options.terminal || (options.stopped && options.legacyStopReason
      ? { stopReason: options.legacyStopReason } : null);
    var presentation = isDone ? terminalPresentation(terminalInfo) : null;
    if (presentation && options.stopped) settleTerminalToolCalls(visible, presentation.detail, presentation.status);

    var panel = document.createElement(isDone ? 'details' : 'div');
    panel.className = 'memda-live-activity';
    if (hasSegmentContent) panel.classList.add('has-narration');
    if (isDone) {
      panel.classList.add('completed');
      if (options.stopped) panel.classList.add('stopped');
      if (presentation) panel.classList.add('memda-terminal-' + presentation.family);
      panel.setAttribute('role', 'region');
      panel.setAttribute('aria-label', 'Memda activity log');
      // A terminal state the user hasn't seen yet must not hide behind a
      // collapsed summary line (that's how a long terminal state went unseen) — expand by
      // default whenever the turn ended in anything other than 'completed'.
      panel.open = !!presentation;
    } else {
      panel.setAttribute('role', 'status');
      panel.setAttribute('aria-live', 'polite');
    }

    var header = document.createElement(isDone ? 'summary' : 'div');
    header.className = 'memda-live-activity-header';
    if (isDone) {
      var chevron = document.createElement('span');
      chevron.className = 'memda-live-activity-chevron';
      chevron.textContent = '▶';
      header.appendChild(chevron);
    }

    var title = document.createElement('span');
    title.className = 'memda-live-activity-title';
    var fileCount = activityChangedFileCount(options.codingSummary);
    if (presentation) {
      // Replaces the bare "Activity · N steps" header with the interruption
      // headline; step/file counts move to a secondary line below.
      title.textContent = presentation.icon + ' ' + presentation.title;
    } else if (window.CTM_MEMDA_ACTIVITY_HEADER_COPY !== false) {
      title.textContent = activityHeaderCopy(visible, options);
    } else if (isDone) {
      var titleText = visible.length ? 'Activity · ' + visible.length + (visible.length === 1 ? ' step' : ' steps') : 'Activity';
      if (fileCount) titleText += ' · ' + fileCount + (fileCount === 1 ? ' file changed' : ' files changed');
      title.textContent = titleText;
    } else {
      title.textContent = visible.length + (visible.length === 1 ? ' step' : ' steps');
    }
    header.appendChild(title);

    var summary = document.createElement('span');
    summary.className = 'memda-live-activity-summary';
    if (presentation) summary.classList.add('memda-terminal-detail');
    summary.textContent = presentation ? presentation.detail : (isDone ? (options.summary || liveActivitySummary(visible)) : '');
    header.appendChild(summary);
    if (options.timestamp) {
      var time = document.createElement('span');
      time.className = 'memda-answer-card-time';
      time.textContent = fmtTime(options.timestamp);
      time.title = String(options.timestamp);
      header.appendChild(time);
    }
    panel.appendChild(header);

    // The strip itself lives in the runtime-helpers module (this file is at its
    // size ceiling) and takes the attempt-class/summary/label helpers as
    // arguments, the way buildThinkingFragment takes reasoningStateCopy.
    var retryHistory = sessionRuntimeHelpers().buildRetryHistory(providerAttempts,
      providerAttemptClasses, providerAttemptSummary, providerAttemptClassLabel);
    if (retryHistory) panel.appendChild(retryHistory);

    var liveReasoningIndex = -1;
    if (!isDone && segments) {
      for (var reasoningIndex = segments.length - 1; reasoningIndex >= 0; reasoningIndex--) {
        if (segments[reasoningIndex] && segments[reasoningIndex].kind === 'reasoning'
            && String(segments[reasoningIndex].text || '').trim()) {
          liveReasoningIndex = reasoningIndex;
          break;
        }
      }
    }
    var effectiveTurnState = options.turnState || null;
    if (effectiveTurnState && effectiveTurnState.state === 'waiting_for_model' && visible.length) {
      effectiveTurnState = null;
    }
    var fallbackReasoningText = '';
    if (!isDone && !effectiveTurnState) {
      for (var actionIndex = visible.length - 1; actionIndex >= 0; actionIndex--) {
        var actionCall = visible[actionIndex];
        if (isThinkToolCall(actionCall)) continue;
        if (!actionCall.status || actionCall.status === 'working' || actionCall.status === 'awaiting_permission') {
          effectiveTurnState = liveToolActionState(
            actionCall,
            actionCall.timestamp || actionCall.startedAt || Date.now()
          );
          break;
        }
      }
      if (!effectiveTurnState && liveReasoningIndex < 0) {
        for (var thoughtIndex = visible.length - 1; thoughtIndex >= 0; thoughtIndex--) {
          if (!isThinkToolCall(visible[thoughtIndex])) continue;
          fallbackReasoningText = toolPreviewText(visible[thoughtIndex]) || 'Memda is thinking';
          break;
        }
      }
    }
    var currentActionOwnsFocus = !!(effectiveTurnState && effectiveTurnState.kind === 'action');
    if (!isDone && (liveReasoningIndex >= 0 || effectiveTurnState || fallbackReasoningText)) {
      var focus = document.createElement('section');
      focus.className = 'memda-live-focus';
      var focusLabel = document.createElement('div');
      focusLabel.className = 'memda-live-focus-label';
      var focusBody = document.createElement('div');
      focusBody.className = 'memda-live-focus-body';
      if (currentActionOwnsFocus) {
        focus.classList.add('current-action');
        focusLabel.textContent = 'Current action';
        focusBody.textContent = String(effectiveTurnState.label || 'Working');
      } else if (liveReasoningIndex >= 0) {
        focus.classList.add('reasoning');
        focusLabel.textContent = reasoningSegmentLabel(segments[liveReasoningIndex], true);
        focusBody.textContent = String(segments[liveReasoningIndex].text || '').trim();
      } else if (fallbackReasoningText) {
        focus.classList.add('reasoning');
        focusLabel.textContent = 'Reasoning';
        focusBody.textContent = fallbackReasoningText;
      } else {
        focus.classList.add('turn-state');
        focusLabel.textContent = 'Current state';
        focusBody.textContent = String(effectiveTurnState.label || 'Working');
      }
      focus.appendChild(focusLabel);
      focus.appendChild(focusBody);
      panel.appendChild(focus);
    }

    if (presentation) {
      var stepMeta = document.createElement('div');
      stepMeta.className = 'memda-live-activity-stepmeta';
      var stepMetaText = visible.length
        ? (visible.length + (visible.length === 1 ? ' step shown' : ' steps shown'))
        : 'No steps shown';
      if (fileCount) stepMetaText += ' · ' + fileCount + (fileCount === 1 ? ' file changed' : ' files changed');
      stepMeta.textContent = stepMetaText;
      panel.appendChild(stepMeta);
    }

    // Append-only progress log: render EVERY step so the full progression
    // stays scannable. The list grows with the turn and never scrolls
    // internally — a nested scrollback inside the page scroller hid steps and
    // trapped the wheel, so the page scroller is the only one.
    var list = document.createElement('div');
    list.className = 'memda-live-activity-list';
    var traceSegments = segments;
    if (liveReasoningIndex >= 0 && !currentActionOwnsFocus) {
      traceSegments = segments.filter(function(_, index) { return index !== liveReasoningIndex; });
    }
    if (traceSegments && traceSegments.length) {
      appendSegmentedActivityItems(list, traceSegments, visible, options);
      if (options.segmentsDropped) {
        var dropped = document.createElement('div');
        dropped.className = 'memda-activity-narration memda-activity-segments-dropped';
        dropped.textContent = '+' + options.segmentsDropped + ' steps'
          + (options.segmentsDroppedChars ? ' · ' + options.segmentsDroppedChars + ' chars' : '') + ' not shown';
        list.appendChild(dropped);
      }
    } else {
      appendSegmentedActivityItems(list, [], visible, options);
    }
    panel.appendChild(list);

    // The coding-summary card is the only place a turn's
    // verified/unverified state and the new answered_from_context/
    // partial_answer outcomes get an honest, non-suppressible badge — folding
    // its cwd/file facts into the footer below was not enough.
    // Shared with Review through message-renderer.js (render-parity HARD
    // RULE) — this call gives MR.renderCodingSummaryHtml its first live
    // caller instead of forking a second copy of the markup here.
    if (isDone && options.codingSummary) {
      var MRSummary = window.MR;
      if (MRSummary && typeof MRSummary.renderCodingSummaryHtml === 'function'
          && typeof MRSummary._cardElFromHtml === 'function') {
        var summaryHtml = MRSummary.renderCodingSummaryHtml(options.codingSummary);
        var summaryEl = summaryHtml ? MRSummary._cardElFromHtml(summaryHtml) : null;
        if (summaryEl) panel.appendChild(summaryEl);
      }
    }

    // Fold the coding_summary cwd fact into a small footer so it isn't lost
    // now that the synthesized "Final summary" card no longer renders it.
    if (isDone && options.codingSummary && options.codingSummary.cwd) {
      var footer = document.createElement('div');
      footer.className = 'memda-live-activity-footer';
      footer.textContent = 'cwd: ' + options.codingSummary.cwd;
      panel.appendChild(footer);
    }

    // one-click Resume/Retry/Details, scoped to the buttons the status
    // vocabulary actually allows for this terminal state.
    if (presentation) {
      var actionsRow = renderTerminalActionsRow(options.sessionId || '', options.messageIndex, terminalInfo, presentation);
      if (actionsRow) panel.appendChild(actionsRow);
    }

    // Stick to the latest step (deferred so layout has measured the new row).
    // The list is rebuilt per render, so the slot lives on a per-session object (latest list wins).
    var liveSlot = _liveActivityScrollSlots[options.sessionId || ''] || (_liveActivityScrollSlots[options.sessionId || ''] = {});
    requestOwnerFrame(liveSlot, '_liveActivityScrollRaf', function stickLiveActivityToBottom() {
      list.scrollTop = list.scrollHeight;
    });
    var sharedPrimitives = window.CTM_AGENT_UI_FLAGS && window.CTM_AGENT_UI_FLAGS.sharedRenderer === false ? null : window.AgentUIPrimitives;
    if (sharedPrimitives && typeof sharedPrimitives.createActivity === 'function') {
      panel = sharedPrimitives.createActivity({
        status: options.completed ? 'completed' : options.stopped ? 'cancelled' : 'running'
      }, { contentNode: panel });
    }
    return panel;
  }

  // Nearest preceding user prompt (walking back from messageIndex through the
  // live message buffer) eligible for Retry — same rule as
  // automaticRetryPrompt/renderAttemptControls (never duplicated): the
  // prompt's last send attempt must have failed/been cancelled/interrupted.
  // Reused (not reimplemented) by retryCanonicalTurn below.
  function findRetryablePromptForActivityCard(ws, messageIndex) {
    if (!ws || !Array.isArray(ws.messages) || !Number.isFinite(Number(messageIndex))) return null;
    var idx = Number(messageIndex);
    for (var i = idx - 1; i >= 0; i--) {
      var candidate = ws.messages[i];
      if (candidate && candidate.role === 'user') {
        if (!candidate.canonicalTurnId) return null;
        var attempts = Array.isArray(candidate.attempts) ? candidate.attempts : [];
        if (!attempts.length) return null;
        var last = attempts[attempts.length - 1];
        return last && ['failed', 'cancelled', 'interrupted'].indexOf(last.status) >= 0 ? candidate : null;
      }
    }
    return null;
  }

  // the client's `ws.isGenerating` flag is a local model that can get stuck true
  // after a dropped/raced event, which used to make Continue run gate on it
  // AND permanently disable itself with no recovery (a click that no-opped
  // left the button disabled forever — worse than doing nothing). Whether a
  // turn is truly live is instead read from the server-pushed work-state
  // (workStateHasActiveWork), the same signal the WORK bar itself trusts.
  function sessionHasLiveMemdaTurn(ws) {
    return !!(ws && workStateHasActiveWork(ws.workState));
  }

  // Resume: submits the literal text "continue" through
  // sendOutboundMessage — the SAME normal prompt-submission path a manually
  // typed "continue" takes (no new server endpoint) — plus resumeOfTurnId
  // when the terminal record carries one, for the server/orchestrator to
  // thread as interruption context if it chooses to. Disables the button
  // immediately (double-dispatch guard) and no-ops if the session is already
  // generating (Resume is only ever offered while idle, so the queue-aware
  // sendMessage() gate a busy composer uses doesn't apply here).
  async function resumeTerminalTurn(id, terminal, btn) {
    var ws = getState(id);
    if (!ws || sessionHasLiveMemdaTurn(ws)) {
      // a guard trip must never permanently disable the button; the
      // user can always try again once the (possibly stale) live-turn signal
      // clears.
      if (btn) { btn.disabled = false; btn.textContent = btn._memdaIdleLabel || 'Continue run'; }
      if (typeof toast === 'function') toast('A turn is already running.', { type: 'info' });
      return;
    }
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Continuing…';
    }
    var sendOpts = {};
    if (terminal && terminal.turnId) sendOpts.resumeOfTurnId = terminal.turnId;
    var result = await sendOutboundMessage(id, 'continue', [], sendOpts);
    if (result && result.ok && result.queued) {
      // the send path silently converted this into a queued
      // prompt (a race with a turn starting elsewhere). Say so; do not leave
      // "Continuing…" up as if the turn actually resumed.
      if (btn) { btn.disabled = false; btn.textContent = 'Queued — Memda is busy'; }
      return;
    }
    if (!result || !result.ok) {
      if (btn) {
        btn.disabled = false;
        btn.textContent = btn._memdaIdleLabel || 'Continue run';
      }
      if (typeof toast === 'function' && result && result.error) toast(result.error, { type: 'error', key: 'memda-resume-turn-failed:' + id, sessionId: id });
    }
  }

  // "Send as resume": generalizes resumeTerminalTurn (above) from the
  // literal "continue" to an arbitrary stranded queue item's own text/images
  // — same resume path (sendOutboundMessage + resumeOfTurnId), same
  // double-dispatch guard. Removes the item from the queue only after the
  // server accepted the send, so a failed dispatch leaves it queued (never
  // silently dropped).
  async function sendQueuedItemAsResume(id, item, terminal, btn) {
    var ws = getState(id);
    if (!ws || sessionHasLiveMemdaTurn(ws) || !item) {
      if (btn) { btn.disabled = false; btn.textContent = 'Send as resume'; }
      if (ws && sessionHasLiveMemdaTurn(ws) && typeof toast === 'function') toast('A turn is already running.', { type: 'info' });
      return;
    }
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Resuming…';
    }
    var text = String(item.text || item.title || '').trim() || 'continue';
    var attachments = Array.isArray(item.images)
      ? item.images.map(function(im, i) { return normalizeQueueImage(im, i); })
      : [];
    var sendOpts = {};
    if (terminal && terminal.turnId) sendOpts.resumeOfTurnId = terminal.turnId;
    var result = await sendOutboundMessage(id, text, attachments, sendOpts);
    if (result && result.ok) {
      queuePostAction(id, 'remove', { itemId: item.id });
      if (result.queued && btn) btn.textContent = 'Queued — Memda is busy';
    } else {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Send as resume';
      }
      if (typeof toast === 'function' && result && result.error) toast(result.error, { type: 'error', key: 'memda-resume-queued-item-failed:' + id, sessionId: id });
    }
  }

  // ---------- out-of-band notification ----------
  // Reuses the app-wide Notification permission pattern already established
  // in index.html (lazy request-on-first-click + Notification.permission as
  // the source of truth) rather than inventing a second one; the localStorage
  // flag below is a narrow, additional belt-and-suspenders memory of a
  // decline for contexts where the live Notification API isn't queryable
  // (e.g. between page loads before the API has settled).
  var MEMDA_NOTIF_DECLINED_KEY = 'memda-notif-declined';

  function memdaNotificationPermissionDenied() {
    try {
      if (typeof Notification !== 'undefined' && Notification.permission === 'denied') return true;
    } catch (_) { /* expected: Notification API unavailable in this context */ }
    try {
      return localStorage.getItem(MEMDA_NOTIF_DECLINED_KEY) === '1';
    } catch (_) {
      return false;
    }
  }

  function maybeRequestMemdaNotificationPermission() {
    try {
      if (typeof Notification === 'undefined' || Notification.permission !== 'default') return;
      Notification.requestPermission().then(function(result) {
        if (result === 'denied') {
          try { localStorage.setItem(MEMDA_NOTIF_DECLINED_KEY, '1'); } catch (_) {}
        }
      });
    } catch (_) { /* expected: Notification API unavailable in this context */ }
  }

  function fireMemdaTerminalNotification(id, presentation) {
    try {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted' || (window.CtmNotifyPrefs && !window.CtmNotifyPrefs.notificationsEnabled())) return; // speaker button: notifications off
      var session = state.sessions.get(id);
      var label = (session && session.meta && (session.meta.label || session.meta.title)) || 'Memda session';
      var n = new Notification(label + ' interrupted', {
        body: presentation.reasonPhrase ? capitalizeFirst(presentation.reasonPhrase) + '.' : presentation.title,
        tag: 'memda-interrupted-' + id, silent: !!(window.CtmNotifyPrefs && typeof window.CtmNotifyPrefs.soundsEnabled === 'function' && !window.CtmNotifyPrefs.soundsEnabled()), // silent pop-up while the speaker is muted (module absent → silent:false).
        requireInteraction: false,
      });
      n.onclick = function() {
        try { window.focus(); } catch (_) {}
        if (typeof activateTab === 'function') activateTab(id);
        n.close();
      };
    } catch (_) { /* expected: Notification API may fail in some contexts */ }
  }

  // A Web Notification fires the moment a session
  // transitions into any needs-you terminal state while the tab is hidden.
  // Pure eligibility (decideMemdaTerminalNotification) gates the
  // side-effecting fire below; never notifies for 'completed' because
  // terminalPresentation() already returns null for that status.
  function notifyMemdaTerminalIfEligible(id, ws, terminal) {
    var presentation = terminalPresentation(terminal);
    if (!presentation) return;
    maybeRequestMemdaNotificationPermission();
    var eligible = decideMemdaTerminalNotification({
      status: presentation.status,
      documentHidden: typeof document !== 'undefined' && !!document.hidden,
      permissionDenied: memdaNotificationPermissionDenied(),
      lastNotifiedAt: ws && ws._lastTerminalNotifyAt,
      now: Date.now()
    });
    if (!eligible) return;
    if (ws) ws._lastTerminalNotifyAt = Date.now();
    fireMemdaTerminalNotification(id, presentation);
  }

  function terminalDetailsJson(terminal) {
    try {
      if (terminalIsRequestInvariant(terminal)) {
        return JSON.stringify(requestInvariantDetails(terminal), null, 2);
      }
      return JSON.stringify(terminal || {}, null, 2);
    } catch (_) {
      return String(terminal);
    }
  }

  function syncTerminalActionAvailability(sessionId) {
    var ws = getState(sessionId);
    var root = document.getElementById('memda-session-' + sessionId);
    if (!root) return;
    var hideIdleOnlyActions = sessionHasLiveMemdaTurn(ws);
    var actions = root.querySelectorAll('[data-memda-idle-only-action="true"]');
    for (var i = 0; i < actions.length; i++) {
      actions[i].hidden = hideIdleOnlyActions;
    }
  }

  function renderTerminalActionsRow(sessionId, messageIndex, terminal, presentation) {
    if (!presentation) return null;
    var ws = getState(sessionId);
    var retryPrompt = findRetryablePromptForActivityCard(ws, messageIndex);
    var actionPlan = decideTerminalActions(terminal, { hasRetryableAttempt: !!retryPrompt });
    if (!actionPlan.resume && !actionPlan.retry && !actionPlan.details) return null;

    var row = document.createElement('div');
    row.className = 'memda-terminal-actions';

    if (actionPlan.resume) {
      var resumeBtn = document.createElement('button');
      resumeBtn.type = 'button';
      resumeBtn.className = 'memda-terminal-action-btn primary';
      resumeBtn.setAttribute('data-memda-idle-only-action', 'true');
      resumeBtn.hidden = sessionHasLiveMemdaTurn(ws);
      resumeBtn.textContent = '▶ Continue run';
      resumeBtn._memdaIdleLabel = 'Continue run';
      resumeBtn.addEventListener('click', function() { resumeTerminalTurn(sessionId, terminal, resumeBtn); });
      row.appendChild(resumeBtn);
    }

    if (actionPlan.retry && retryPrompt) {
      var retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'memda-terminal-action-btn';
      retryBtn.setAttribute('data-memda-idle-only-action', 'true');
      retryBtn.hidden = sessionHasLiveMemdaTurn(ws);
      retryBtn.textContent = '↻ Retry from prompt';
      retryBtn.addEventListener('click', function() {
        retryBtn.disabled = true;
        retryCanonicalTurn(sessionId, retryPrompt);
      });
      row.appendChild(retryBtn);
    }

    if (actionPlan.details) {
      var details = document.createElement('details');
      details.className = 'memda-terminal-details';
      var detailsSummary = document.createElement('summary');
      detailsSummary.textContent = 'Details';
      details.appendChild(detailsSummary);
      var pre = document.createElement('pre');
      pre.className = 'memda-terminal-details-pre';
      pre.textContent = terminalDetailsJson(terminal);
      details.appendChild(pre);
      row.appendChild(details);
    }

    return row;
  }

  function renderLiveActivityItem(tc) {
    var status = (tc && tc.status) || 'working';
    var item = document.createElement('details');
    item.className = 'memda-live-activity-item ' + status;

    var row = document.createElement('summary');
    row.className = 'memda-live-activity-row ' + status;
    var label = displayToolName((tc && (tc.name || tc.tool)) || 'tool') || 'activity';
    var preview = toolPreviewText(tc);
    row.title = preview ? label + ': ' + preview : label;
    row.setAttribute('aria-label', 'Show details for ' + label + (preview ? ': ' + preview : ''));

    var arrow = document.createElement('span');
    arrow.className = 'memda-live-activity-arrow';
    arrow.textContent = '\u25B6';
    row.appendChild(arrow);

    var dot = document.createElement('span');
    dot.className = 'memda-live-activity-dot';
    row.appendChild(dot);

    var main = document.createElement('div');
    main.className = 'memda-live-activity-main';

    var name = document.createElement('span');
    name.className = 'memda-live-activity-name';
    name.textContent = label;
    main.appendChild(name);

    var text = document.createElement('span');
    text.className = 'memda-live-activity-text';
    text.textContent = preview;
    main.appendChild(text);
    row.appendChild(main);

    var meta = document.createElement('span');
    meta.className = 'memda-live-activity-meta';
    meta.textContent = toolStatusLabel(tc);
    row.appendChild(meta);
    item.appendChild(row);

    var detail = renderToolDetail(tc);
    detail.classList.add('memda-live-activity-detail');
    item.appendChild(detail);
    return item;
  }

  // A
  // tool_result event's output is unbounded — a single record can be very large.
  // tc.output feeds toolPreviewText, renderToolDetail's
  // JSON.parse/JSON.stringify pretty-print (_formatToolOutput), and the shared
  // MR.toolConversationEventFromTc render path — clamping once here at ingestion
  // bounds all of them. The untouched original is kept on tc._outputFull so
  // renderToolDetail can offer an explicit "Show full output" expand.
  function _applyStreamClampToToolCall(tc) {
    if (!tc) return;
    var raw = tc.output == null ? '' : String(tc.output);
    var clampEnabled = window.CTM_STREAM_PART_CLAMP !== false && window.StreamGuards
      && typeof window.StreamGuards.clampStreamPart === 'function';
    var clamp = clampEnabled
      ? window.StreamGuards.clampStreamPart(raw)
      : { text: raw, clamped: false, originalBytes: raw.length };
    tc.output = clamp.text;
    if (clamp.clamped) {
      tc._outputFull = raw;
      tc._outputOriginalBytes = clamp.originalBytes;
    } else {
      delete tc._outputFull;
      delete tc._outputOriginalBytes;
    }
  }

  function normalizeToolCall(tc) {
    tc = tc || {};
    var out = {
      name: tc.name || tc.tool || '',
      tool: tc.tool || tc.name || '',
      summary: tc.summary || '',
      result_summary: tc.result_summary || '',
      args: tc.args != null ? tc.args : (tc.input != null ? tc.input : null),
      status: tc.status || 'working',
      output: tc.output || tc.result || '',
      duration_ms: tc.duration_ms != null ? tc.duration_ms : tc.durationMs,
      startedAt: tc.startedAt || tc.started_at || tc.startAt || tc.timestamp || '',
      completedAt: tc.completedAt || tc.completed_at || tc.endAt || tc.finishedAt || '',
      timestamp: tc.timestamp || tc.startedAt || tc.started_at || '',
    };
    if (tc.id) out.id = tc.id;
    // carries the client-synthesised-placeholder flag through so a
    // turn that dies before any real activity can tell "the agent said
    // nothing" apart from "the agent said this and then failed" (see the
    // 'thinking' case above and settleTerminalToolCalls/settleThinkingActivity
    // below).
    if (tc.synthetic) out.synthetic = true;
    return out;
  }

  function settleThinkingActivity(assistant, completedAt) {
    var toolCalls = assistant && Array.isArray(assistant.toolCalls) ? assistant.toolCalls : [];
    var endAt = completedAt || Date.now();
    for (var i = 0; i < toolCalls.length; i++) {
      var call = toolCalls[i];
      if (!call || (call.name !== 'think' && call.tool !== 'think')) continue;
      if (!call.status || call.status === 'working') call.status = 'done';
      if (!call.summary || call.synthetic || call.summary === 'Memda is thinking') call.summary = 'Thinking complete';
      if (!call.completedAt) call.completedAt = endAt;
      if (call.duration_ms == null && call.startedAt) {
        var start = typeof call.startedAt === 'number' ? call.startedAt : Date.parse(call.startedAt);
        var end = typeof call.completedAt === 'number' ? call.completedAt : Date.parse(call.completedAt);
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) call.duration_ms = end - start;
      }
    }
  }

  function latestUserMessageUuid(ws) {
    return sessionRuntimeHelpers().latestUserMessageUuid(ws);
  }

  function completedLiveActivityMessage(assistant, timestamp, ownerMessageUuid) {
    if (!assistant) return null;
    settleThinkingActivity(assistant);
    var toolCalls = Array.isArray(assistant.toolCalls) ? cloneJsonSafe(assistant.toolCalls, []) : [];
    var segments = liveTurnSegments(assistant);
    var providerAttempts = Array.isArray(assistant.providerAttempts)
      ? cloneJsonSafe(assistant.providerAttempts, []) : [];
    if (!renderableToolCalls(toolCalls).length && !liveSegmentsHaveText(segments)
      && !codingSummaryHasFacts(assistant.codingSummary) && !providerAttempts.length) return null;
    return {
      role: 'system',
      content: 'Memda activity log for this prompt.',
      timestamp: timestamp || Date.now(),
      toolCalls: toolCalls,
      liveActivity: true,
      agentLabel: 'Memda',
      metadata: {
        source: 'memda-live-completed-turn-activity',
        completed: true,
        ownerMessageUuid: ownerMessageUuid || undefined,
        turnSegments: segments || undefined,
        // Folded into the collapsed Activity card's header/footer
        // (N file changed / cwd) now that the synthesized summary card is gone.
        codingSummary: assistant.codingSummary || null,
        providerAttempts: providerAttempts
      }
    };
  }

  // ---------- Terminal-state presentation ----------
  // Single source of truth for turning the durable `turn_terminal` contract
  // ({status, reason, source, message, providerError, ...}), or for
  // history predating that record, the legacy 2-bucket stopReason into card
  // copy and button decisions. Pure/no-DOM so the card renders identically
  // whether it arrived live (SSE) or via the reloaded history projection, and
  // is unit-testable through the MemdaSession._terminal*ForTest hooks below.
  // The reason-coverage gate: one
  // plain phrase per memda failureKind (packages/agent/coding/failure-kinds.js —
  // tests/memda-failure-kind-coverage.test.js enforces the two stay in sync).
  // Consulted by terminalReasonPhrase's failed branch AFTER
  // providerError.userMessage / terminal.message (which carry the specific
  // detail) and BEFORE the generic fallback.
  var TERMINAL_FAILED_KIND_PHRASES = {
    internal_error: 'the coding runtime hit an internal error',
    retry_budget_exhausted: 'the provider retry budget was exhausted',
    response_validation_failed: 'the provider response failed validation',
    request_validation_failed: 'invalid provider request',
    remote_provider_invalid: 'the remote provider returned an invalid result',
    provider_deadline: 'the provider did not answer before its deadline',
    provider_stream_idle: 'the provider stream went silent past its idle limit',
    overflow_after_compaction: 'the context overflowed even after compaction',
    overflow_compaction_failed: 'context compaction failed',
    cancellation: 'the run was cancelled',
    fatal_config: 'a fatal configuration error stopped the run',
    cli_fallback_timeout: 'the fallback CLI agent timed out',
    cli_fallback_failed: 'the fallback CLI agent failed',
    auth_interactive_required: 'a tool needs interactive authentication a headless run cannot complete',
    no_provider_configured: 'no LLM provider is configured',
    agent_runtime_failed: 'the run failed before a final response',
    cli_auth_failed: 'Codex could not authenticate. Run `codex login` in a terminal, then Resume.',
    WORKSPACE_REVISION_ERROR: 'the workspace could not be snapshotted',
    WORKSPACE_NOT_GIT: 'the working directory is not a git worktree' };
  var TERMINAL_STOPPED_EARLY_PHRASES = {
    max_turns: 'the turn limit was reached',
    no_progress_guard: 'no progress was being made',
    no_progress_redrive: 'no progress after a retry',
    deadline: 'the time limit was reached',
    deadline_wrapup: 'wrapping up before the time limit',
    step_ceiling: 'the step limit was reached',
    timeout: 'the run timed out',
    verification_failed: 'verification failed',
    verification_evidence_unusable: 'verification ran but its recorded evidence could not be trusted',
    completion_audit: window.CTM_MEMDA_PLAIN_STATUS_COPY !== false
      ? 'the model finished without proving the remaining plan items'
      : 'completion audit failed',
    output_cap: window.CTM_MEMDA_PLAIN_STATUS_COPY !== false
      ? 'a response-size limit cut off the model\'s work'
      : 'output cap reached',
    finalization_error: 'an error while finalizing the run',
    finalization_failed: 'finalizing the run did not complete',
    ownership: 'no owned file changes were detected to finalize',
    acceptance: 'the delivered work did not pass acceptance checks',
    review: 'the final review found a blocking issue'
  };
  var TERMINAL_FAMILY_META = {
    stopped_user: { family: 'stopped-user', icon: '■', label: 'You stopped this run' },
    stopped_early: { family: 'stopped-early', icon: '⏸', label: 'Stopped early — needs you' },
    blocked: { family: 'stopped-early', icon: '⏸', label: 'Blocked — needs you' }, canceled: { family: 'stopped-user', icon: '■', label: 'You stopped this run' },
    failed: { family: 'failed', icon: '⛔', label: 'Run failed' },
    interrupted_infra: { family: 'interrupted-infra', icon: '⛔', label: 'Run interrupted' }
  };
  function terminalStatusOf(terminal) {
    var status = terminal && typeof terminal === 'object' ? String(terminal.status || '').trim() : '';
    return TERMINAL_FAMILY_META[status] ? status : '';
  }
  // history carries only a 2-bucket stopReason ('error'|'cancelled')
  // on metadata.stopReason — no `terminal` record at all. Treat that as its
  // own "legacy" family so old sessions still render a distinct, actionable
  // card instead of silently falling back to nothing.
  function terminalIsLegacy(terminal) {
    return !!(terminal && typeof terminal === 'object' && !terminalStatusOf(terminal)
      && (terminal.stopReason === 'error' || terminal.stopReason === 'cancelled'));
  }
  function capitalizeFirst(text) {
    text = String(text || '');
    return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
  }

  function terminalReasonPhrase(terminal) {
    var status = terminalStatusOf(terminal);
    if (status === 'stopped_user') return 'you stopped this run';
    if (status === 'canceled') return 'you stopped this run';
    if (status === 'blocked') { var remaining = terminal && terminal.finalizationResult && terminal.finalizationResult.remainingWork; return terminal && terminal.message ? String(terminal.message) : (Array.isArray(remaining) && remaining.length ? String(remaining[0]) : 'required work remains'); }
    if (status === 'stopped_early') {
      var reason = String((terminal && terminal.reason) || '').trim();
      return TERMINAL_STOPPED_EARLY_PHRASES[reason] || 'a limit was reached before the task finished';
    }
    if (status === 'failed') {
      if (terminalIsRequestInvariant(terminal)) return 'invalid provider request';
      var providerError = terminal && terminal.providerError;
      if (providerError && providerError.userMessage) return String(providerError.userMessage);
      if (terminal && terminal.message) return String(terminal.message);
      if (terminal && terminal.failureDetail && String(terminal.failureDetail).trim()) return String(terminal.failureDetail).trim().slice(0, 200);
      var failedKindPhrase = TERMINAL_FAILED_KIND_PHRASES[String((terminal && terminal.reason) || '').trim()];
      if (failedKindPhrase) return failedKindPhrase;
      return 'the run failed before a final response';
    }
    if (status === 'interrupted_infra') {
      var detectedBy = terminal && (terminal.detectedBy || terminal.source);
      if (detectedBy === 'boot_sweep') return 'Memda restarted before this run finished';
      if (terminal && terminal.message) return String(terminal.message);
      return 'provider stopped responding';
    }
    if (terminalIsLegacy(terminal)) {
      return terminal.stopReason === 'error'
        ? 'stopped after an error before a final response'
        : 'stopped before a final response';
    }
    return 'stopped before a final response';
  }

  function terminalIsRequestInvariant(terminal) {
    var providerError = terminal && terminal.providerError;
    return !!(terminal && String(terminal.reason || '') === 'request_validation_failed')
      || !!(providerError && (String(providerError.type || providerError.channel || '') === 'request_invariant'
        || providerError.requestValidation || providerError.request_validation));
  }

  function requestInvariantDetails(terminal) {
    var providerError = terminal && terminal.providerError || {};
    var validation = providerError.requestValidation || providerError.request_validation || {};
    var details = {
      provider: String(validation.provider || providerError.provider || ''),
      modelFamily: String(validation.modelFamily || validation.model_family || providerError.modelFamily || ''),
      code: String(validation.code || validation.channelCode || providerError.channelCode || ''),
      diagnosticId: String(validation.diagnosticId || validation.diagnostic_id || providerError.diagnosticId || ''),
      repairAttempted: validation.repairAttempted === true || validation.repair_attempted === true || providerError.repairAttempted === true,
      providerCalled: validation.providerCalled === true || validation.provider_called === true || providerError.providerCalled === true,
      toolExecutionAllowed: validation.toolExecutionAllowed === true || validation.tool_execution_allowed === true || providerError.toolExecutionAllowed === true,
    };
    return details;
  }

  // The status vocabulary: every non-completed terminal state
  // renders a color-coded card with a plain-words reason. Returns null when
  // there is nothing terminal to show (a completed turn, or no info at all)
  // so callers fall back to the ordinary completed-turn rendering.
  function terminalPresentation(terminal) {
    var completedOutcome = terminal && terminal.status === 'completed'
      ? String(terminal.outcome || '')
      : '';
    // the honest copy for every one of these
    // outcomes now arrives on terminal.message from the server's own
    // COMPLETED_MESSAGE_BY_OUTCOME lookup (packages/ctm/lib/memda-turn-terminal.js)
    // — this client-side fallback text exists only for a terminal record that
    // predates that map (never derived independently; Review/Conversation
    // render-parity rule). 'answered_from_context'/'unverified_replay' is the
    // repeat-ask-with-no-fresh-evidence shape: honest, non-blocking, same
    // as the other two caveats.
    if (completedOutcome === 'delivered_unverified' || completedOutcome === 'partial_answer'
        || completedOutcome === 'answered_from_context' || completedOutcome === 'unverified_replay') {
      var partial = completedOutcome === 'partial_answer';
      var replay = completedOutcome === 'answered_from_context' || completedOutcome === 'unverified_replay';
      var fallbackTitle = partial
        ? 'Completed with gaps — see Unsolved / Blocked.'
        : (replay ? 'Answered from prior context — no new evidence this turn.' : 'Completed — not independently verified.');
      return {
        status: 'completed',
        family: 'completed-caveat',
        icon: '!',
        label: partial ? 'Completed with gaps' : (replay ? 'Answered from prior context' : 'Not independently verified'),
        title: String(terminal.message || fallbackTitle),
        detail: partial
          ? 'The answer was delivered with unresolved requirements named in the final response.'
          : (replay
            ? 'This repeats an earlier ask and Memda did not gather fresh evidence this turn.'
            : 'The answer was delivered, but Memda could not independently verify every requirement.'),
        reasonPhrase: partial ? 'unresolved requirements remain' : (replay ? 'no new evidence this turn' : 'not independently verified')
      };
    }
    var status = terminalStatusOf(terminal);
    var legacy = !status && terminalIsLegacy(terminal);
    if (!status && !legacy) return null;
    if (status === 'failed' && terminalIsRequestInvariant(terminal)) {
      return {
        status: status,
        family: 'failed',
        icon: '⛔',
        label: 'Run failed',
        title: 'Memda stopped before sending an invalid provider request.',
        detail: 'No tool was run after this error was detected. Nothing is running now.',
        reasonPhrase: 'invalid provider request'
      };
    }
    var meta = TERMINAL_FAMILY_META[status] || { family: 'legacy', icon: '⏸', label: 'Interrupted' };
    var phrase = terminalReasonPhrase(terminal);
    var title = legacy || status === 'stopped_user' || status === 'stopped_early' || status === 'blocked' || status === 'canceled'
      ? meta.label
      : meta.label + ' — ' + phrase;
    if (legacy) title = 'Interrupted — ' + phrase;
    // Mandatory copy rule: every terminal card states plainly
    // that nothing is running now.
    var detail = capitalizeFirst(phrase) + '. Nothing is running now.';
    return {
      status: status || 'legacy',
      family: meta.family,
      icon: meta.icon,
      label: meta.label,
      title: title,
      detail: detail,
      reasonPhrase: phrase
    };
  }

  // a turn-level counterpart to
  // terminalPresentation() — finds the terminal record the durable fold
  // attached to THIS turn (lib/memda-ctm-history.js's
  // _attachMemdaTurnTerminal targets "whichever message the fold most
  // recently produced", which for a turn that produced zero response rows is
  // the turn's own PROMPT message, not a response) and resolves it through
  // the exact same presentation the activity card and the global banner use,
  // so a turn card, its response-meta summary, and the banner never disagree.
  // Deliberately does NOT go through lastTerminalActivityMessage — that
  // helper's "any newer user row hides this" rule is correct for the global
  // banner/stranded-queue affordances (an older turn's Continue action really
  // is superseded by a newer prompt) but a per-turn presentation must still
  // show an older turn's own failed/stopped state inside its own turn group.
  function turnTerminalPresentation(turn) {
    var responses = (turn && turn.responses) || [];
    for (var i = responses.length - 1; i >= 0; i--) {
      var msg = responses[i] && responses[i].message;
      var terminal = msg && msg.metadata && msg.metadata.terminal;
      if (!terminal) continue;
      var presentation = terminalPresentation(terminal);
      if (presentation) return presentation;
    }
    var promptMessage = turn && turn.prompt && turn.prompt.message;
    var promptTerminal = promptMessage && promptMessage.metadata && promptMessage.metadata.terminal;
    return promptTerminal ? terminalPresentation(promptTerminal) : null;
  }

  function turnTerminalSummaryLabel(presentation) {
    if (!presentation) return '';
    return presentation.icon + ' ' + presentation.label + ' — ' + presentation.reasonPhrase;
  }

  // a failed turn's trailing assistant text never becomes a "Final answer" card —
  // it renders inside the ⛔-family panel (.memda-live-activity/.memda-terminal-<family>); `leading` mounts the turn's thinking disclosure as the panel's first child, after the header.
  function renderFailedTurnNarrationPanel(narration, terminal, sessionId, timestamp, leading) {
    var presentation = terminalPresentation(terminal) || {
      family: 'failed', icon: '⛔', title: 'Run interrupted', detail: 'Nothing is running now.'
    };
    var panel = document.createElement('div');
    panel.className = 'memda-live-activity completed memda-terminal-' + presentation.family;
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', 'Memda activity log');

    var header = document.createElement('div');
    header.className = 'memda-live-activity-header';
    var title = document.createElement('span');
    title.className = 'memda-live-activity-title';
    title.textContent = presentation.icon + ' ' + presentation.title;
    header.appendChild(title);
    var summaryEl = document.createElement('span');
    summaryEl.className = 'memda-live-activity-summary memda-terminal-detail';
    summaryEl.textContent = presentation.detail || '';
    header.appendChild(summaryEl);
    if (timestamp) {
      var time = document.createElement('span');
      time.className = 'memda-answer-card-time';
      time.textContent = fmtTime(timestamp);
      time.title = String(timestamp);
      header.appendChild(time);
    }
    panel.appendChild(header);
    if (leading) panel.appendChild(leading);

    if (narration && String(narration).trim()) {
      var focus = document.createElement('section');
      focus.className = 'memda-live-focus';
      var focusLabel = document.createElement('div');
      focusLabel.className = 'memda-live-focus-label';
      focusLabel.textContent = 'Last narration before failure';
      focus.appendChild(focusLabel);
      var focusBody = document.createElement('div');
      focusBody.className = 'memda-live-focus-body';
      focusBody.appendChild(renderMarkdownMessageBody(narration, sessionId, ''));
      focus.appendChild(focusBody);
      panel.appendChild(focus);
    }

    if (terminal && terminal.failureDetail) {
      var footer = document.createElement('div');
      footer.className = 'memda-live-activity-footer';
      footer.textContent = String(terminal.failureDetail);
      panel.appendChild(footer);
    }

    return panel;
  }

  // Which buttons a terminal card shows: Resume for
  // every non-completed status; Retry only when the caller found a retryable
  // canonical attempt (reuses the existing attempt-controls eligibility rule
  // — see findRetryablePromptForActivityCard / renderAttemptControls — never
  // duplicated here); Details whenever there is a terminal record to show.
  function decideTerminalActions(terminal, opts) {
    opts = opts || {};
    var presentation = terminalPresentation(terminal);
    if (!presentation) return { resume: false, retry: false, details: false };
    if (presentation.status === 'completed') return { resume: false, retry: false, details: false };
    return {
      resume: true,
      retry: !!opts.hasRetryableAttempt,
      details: true
    };
  }

  // whether queued prompts against this session should
  // show the "Session interrupted — Send as resume / Edit" affordance
  // instead of rendering as an ordinary about-to-be-sent queue item. Pure —
  // reuses terminalPresentation() (the SAME non-completed test the
  // card and the composer bar use, via lastTerminalActivityMessage) so
  // a session only reads "stranded" while its last turn actually ended
  // abnormally and no newer prompt has superseded that record.
  function decideStrandedQueue(terminal, hasActiveQueueItems) {
    return !!(hasActiveQueueItems && terminalPresentation(terminal));
  }

  // pure eligibility decision for the out-of-band
  // interruption notification. Never fires for 'completed' (terminalPresentation
  // already returns null for that, so callers only reach here with a real
  // needs-you status), never fires while the tab is visible, never fires
  // with notifications denied, and is rate-limited so a flapping connection
  // can't spam the OS notification center (one per session per
  // 5 minutes).
  var MEMDA_NOTIFY_RATE_LIMIT_MS = 5 * 60 * 1000;
  function decideMemdaTerminalNotification(opts) {
    opts = opts || {};
    if (!opts.status) return false;
    if (!opts.documentHidden) return false;
    if (opts.permissionDenied) return false;
    var lastAt = Number(opts.lastNotifiedAt) || 0;
    var now = Number(opts.now) || Date.now();
    var rateLimitMs = Number.isFinite(opts.rateLimitMs) ? opts.rateLimitMs : MEMDA_NOTIFY_RATE_LIMIT_MS;
    if (lastAt && (now - lastAt) < rateLimitMs) return false;
    return true;
  }

  // the terminal/cancelled activity card gets a stable identity so it enters
  // the lifecycle store the same way a user echo does (see historyLifecycleItemId's
  // 'turn-activity:' derivation from metadata.ownerMessageUuid, and handleUser's
  // applyHistoryLifecycleEvent call) — a durable, replace-survivable row instead of a
  // uuid-less 'role:system' message that only lived in ws.messages.
  function turnTerminalCardUuid(turnId) {
    return 'turn_terminal:' + String(turnId || '');
  }

  function stoppedActivitySummary(reason) {
    return reason === 'error'
      ? 'Stopped after an error before a final response.'
      : 'Stopped before a final response.';
  }

  // Marks any tool/think call still 'working'/'awaiting_permission' as
  // 'interrupted' when a turn ends without finishing — a
  // dangling "Memda is thinking" row surviving inside a dead card. Runs at
  // append time on the live path, AND again at render time in
  // renderLiveActivity so a server-projected history reload — which has its
  // own, unmodified settle logic in lib/memda-ctm-history.js — gets the same
  // treatment without a second copy of this logic living server-side.
  // a `failed` terminal settles unfinished calls as 'error'/"Thinking
  // failed"; everything else keeps 'interrupted'/"Thinking interrupted".
  // terminalStatus is the raw terminalPresentation() status.
  function settleTerminalToolCalls(toolCalls, fallbackSummary, terminalStatus) {
    var calls = Array.isArray(toolCalls) ? toolCalls : [];
    var settledStatus = terminalStatus === 'failed' ? 'error' : 'interrupted';
    var settledThinkSummary = terminalStatus === 'failed' ? 'Thinking failed' : 'Thinking interrupted';
    for (var i = 0; i < calls.length; i++) {
      var call = calls[i];
      if (!call) continue;
      var isThink = call.name === 'think' || call.tool === 'think';
      var unfinished = !call.status || call.status === 'working' || call.status === 'awaiting_permission';
      if (unfinished) {
        call.status = settledStatus;
        if (isThink) call.summary = settledThinkSummary;
        call.result_summary = call.result_summary || fallbackSummary || '';
      } else if (isThink && (call.synthetic || /is thinking/i.test(String(call.summary || '')))) {
        // A server-projected history reload already flipped status away from
        // 'working' (lib/memda-ctm-history.js's own, unmodified settle pass)
        // but never touched the display text — catch the dangling "Memda is
        // thinking" / synthetic-placeholder copy here regardless of status so
        // a reloaded terminal card never shows it either (the client's
        // own placeholder is not something the agent produced).
        call.summary = settledThinkSummary;
      }
    }
  }

  function stoppedLiveActivityMessage(assistant, timestamp, reason, detail, terminal, ownerMessageUuid) {
    if (!assistant) return null;
    reason = reason === 'error' ? 'error' : 'cancelled';
    var toolCalls = Array.isArray(assistant.toolCalls) ? cloneJsonSafe(assistant.toolCalls, []) : [];
    var summary = stoppedActivitySummary(reason);
    // `reason`'s 2-bucket 'error' covers BOTH failed/interrupted_infra —
    // settle from the granular status so interrupted_infra stays 'interrupted'.
    var settleStatus = terminalStatusOf(terminal);
    settleTerminalToolCalls(toolCalls, summary, settleStatus);
    if (reason === 'error' && detail) {
      for (var i = 0; i < toolCalls.length; i++) {
        var call = toolCalls[i];
        if (call && (call.status === 'interrupted' || call.status === 'error') && !call.output && !call.result && !call.error) {
          call.output = detail;
        }
      }
    }
    var segments = liveTurnSegments(assistant);
    var providerAttempts = Array.isArray(assistant.providerAttempts)
      ? cloneJsonSafe(assistant.providerAttempts, []) : [];
    if (!renderableToolCalls(toolCalls).length && !liveSegmentsHaveText(segments)
      && !codingSummaryHasFacts(assistant.codingSummary) && !providerAttempts.length && !terminal) return null;
    var turnId = ownerMessageUuid || String(timestamp || Date.now()) + ':' + reason;
    return {
      role: 'system',
      content: 'Memda activity log for this prompt.',
      timestamp: timestamp || Date.now(),
      toolCalls: toolCalls,
      liveActivity: true,
      agentLabel: 'Memda',
      // a stable identity (rather than relying solely on the lifecycle store's
      // metadata-derived 'turn-activity:' key) so historyMessageIdentity — used by the
      // ws.messages-level dedupe/merge paths that don't know about the lifecycle store's
      // liveActivity special-case — resolves this card to the SAME identity everywhere.
      uuid: turnTerminalCardUuid(turnId),
      metadata: {
        source: 'memda-live-stopped-turn-activity',
        completed: true,
        stopped: true,
        ownerMessageUuid: ownerMessageUuid || undefined,
        stopReason: reason,
        activitySummary: summary,
        // Forward-compatible with richer server record (contract:
        // {status,reason,source,message,providerError,...}); null until the
        // server-side keystone lands, defensively read as `|| null` everywhere.
        terminal: terminal || null,
        turnSegments: segments || undefined,
        codingSummary: assistant.codingSummary || null,
        providerAttempts: providerAttempts
      }
    };
  }

  function appendStoppedTurnActivity(ws, reason, detail, timestamp, terminal, id) {
    if (!ws) return false;
    var assistant = ws._currentAssistant;
    if (!assistant && terminal) {
      var existing = lastTerminalActivityMessage(ws);
      if (existing && existing.metadata) {
        existing.metadata.terminal = terminal;
        return true;
      }
      assistant = { toolCalls: [] };
    }
    if (!assistant) return false;
    var activity = stoppedLiveActivityMessage(
      assistant,
      timestamp || Date.now(),
      reason,
      detail,
      terminal,
      latestUserMessageUuid(ws)
    );
    if (!activity) return false;
    // funnel live insertion.
    applyTranscriptMutation(ws, { kind: 'live-append', message: activity });
    ws.messageCount = ws.messages.length;
    // enter the lifecycle store the same way handleUser does for a user echo (see
    // ~:15053-15058) so a subsequent replace-mode history apply treats this durable card
    // as an identity-bearing item eligible for preservation, not silent-drop-eligible
    // system noise.
    if (id != null) {
      var lifecycle = ensureHistoryLifecycle(id, ws);
      applyHistoryLifecycleEvent(lifecycle, {
        item: activity,
        timelineIdentity: lifecycle.key.timelineIdentity,
        generation: lifecycle.coverage.generation,
      });
    }
    return true;
  }

  function rememberAssistantToolLedger(ws) {
    if (!ws || !ws._currentAssistant || !Array.isArray(ws._currentAssistant.toolCalls)) return;
    ws._lastAssistantToolCalls = cloneJsonSafe(ws._currentAssistant.toolCalls, []);
  }

  function markAssistantActivityLogged(message) {
    if (!message || message.role !== 'assistant') return;
    if (!message.metadata || typeof message.metadata !== 'object') message.metadata = {};
    message.metadata.activityLogged = true;
  }

  function backfillCompletedTurnActivityMessages(messages, fallbackToolCalls) {
    if (!Array.isArray(messages) || !messages.length) return [];
    var fallbackVisible = renderableToolCalls(fallbackToolCalls || []);
    var latestAssistantIndex = -1;
    for (var i = messages.length - 1; i >= 0; i--) {
      if (messages[i] && messages[i].role === 'assistant') {
        latestAssistantIndex = i;
        break;
      }
    }

    var withActivity = [];
    for (var messageIndex = 0; messageIndex < messages.length; messageIndex++) {
      var message = messages[messageIndex];
      if (!message) continue;
      if (isCompletedTurnActivityMessage(message)) {
        withActivity.push(message);
        continue;
      }
      if (message.liveActivity) {
        withActivity.push(message);
        continue;
      }
      if (message.role === 'assistant') {
        var messageToolCalls = Array.isArray(message.toolCalls) ? message.toolCalls : [];
        var visibleToolCalls = renderableToolCalls(messageToolCalls);
        var activityToolCalls = visibleToolCalls.length ? messageToolCalls : [];
        if (messageIndex === latestAssistantIndex && fallbackVisible.length > visibleToolCalls.length) {
          activityToolCalls = cloneJsonSafe(fallbackToolCalls || [], []);
          message.toolCalls = cloneJsonSafe(activityToolCalls, []);
        }
        var messageCodingSummary = message.codingSummary || (message.metadata && message.metadata.codingSummary) || null;
        if ((renderableToolCalls(activityToolCalls).length || codingSummaryHasFacts(messageCodingSummary))
          && !isCompletedTurnActivityMessage(withActivity[withActivity.length - 1])) {
          var activity = completedLiveActivityMessage(
            { toolCalls: activityToolCalls, codingSummary: messageCodingSummary },
            message.timestamp,
            message.displayParentUuid || message.parentUuid || ''
          );
          if (activity) {
            withActivity.push(activity);
            markAssistantActivityLogged(message);
          }
        }
      }
      withActivity.push(message);
    }
    return withActivity;
  }

  function removeLegacyLiveToolCards(container) {
    if (!container) return;
    var liveCards = container.querySelectorAll('.memda-tool-card[id^="memda-tc-"]');
    for (var i = 0; i < liveCards.length; i++) liveCards[i].remove();
  }

  function currentMemdaResponseHost(id) {
    var area = document.getElementById('memda-messages-' + id);
    if (!area) return null;
    var ws = getState(id);
    var turn = area.querySelector('.memda-turn.latest-prompt-turn') || area.querySelector('.memda-turn:last-of-type');
    if (!turn) return null;
    var details = turn.querySelector('.memda-turn-responses');
    if (details && ws) {
      // Auto-open the actively-generating turn — unless the user manually
      // collapsed it, which stays sticky even while it's streaming.
      var key = details.dataset.memdaPromptKey;
      var manual = key && ws.promptCollapse && Object.prototype.hasOwnProperty.call(ws.promptCollapse, key)
        ? ws.promptCollapse[key] : null;
      var shouldOpen = manual ? manual === 'open' : true;
      setDetailsOpenProgrammatic(details, shouldOpen);
    }
    return turn.querySelector('.memda-turn-response-body') || null;
  }

  // copy `fresh`'s
  // attributes and children onto `existing` in place, preserving `existing`'s
  // node identity instead of destroy+rebuild. Caller has already verified
  // existing.tagName === fresh.tagName.
  function _morphLiveActivityPanel(existing, fresh) {
    var i, name;
    var existingAttrs = Array.prototype.slice.call(existing.attributes || []);
    for (i = 0; i < existingAttrs.length; i++) {
      name = existingAttrs[i].name;
      if (!fresh.hasAttribute(name)) existing.removeAttribute(name);
    }
    var freshAttrs = Array.prototype.slice.call(fresh.attributes || []);
    for (i = 0; i < freshAttrs.length; i++) {
      var attr = freshAttrs[i];
      if (existing.getAttribute(attr.name) !== attr.value) existing.setAttribute(attr.name, attr.value);
    }
    while (existing.firstChild) existing.removeChild(existing.firstChild);
    while (fresh.firstChild) existing.appendChild(fresh.firstChild);
  }

  function refreshLiveActivity(messagesArea, id, ws) {
    if (!messagesArea || !ws) return;
    // layout READ hoisted before any DOM write in this function — no
    // read-write interleave.
    var wasNearBottom = isNearBottom(messagesArea);
    removeLegacyLiveToolCards(messagesArea);
    var existing = messagesArea.querySelector('#memda-live-activity-' + id);
    var toolCalls = ws._currentAssistant ? ws._currentAssistant.toolCalls : [];
    var panel = renderLiveActivity(toolCalls, {
      segments: ws._currentAssistant ? ws._currentAssistant.segments : null,
      providerAttempts: ws._currentAssistant ? ws._currentAssistant.providerAttempts : null,
      turnState: ws._currentAssistant ? ws._currentAssistant.turnState : null,
      sessionId: id
    });
    if (!panel) {
      if (existing) existing.remove();
      return;
    }
    panel.id = 'memda-live-activity-' + id;
    var runtimeHelpers = sessionRuntimeHelpers();
    if (existing && runtimeHelpers.liveActivitySemanticFingerprint(existing) === runtimeHelpers.liveActivitySemanticFingerprint(panel)) {
      runtimeHelpers.syncLiveActivityTiming(existing, panel);
      updateLatestTurnResponseSummaryForLiveActivity(id, ws);
      scrollToBottom(messagesArea, { force: wasNearBottom });
      return;
    }
    runtimeHelpers.restoreLiveActivityOpenState(panel, runtimeHelpers.liveActivityOpenState(existing));

    // patch the existing panel in place when its tag hasn't changed
    // (the common streaming case) instead of destroy+rebuild every event.
    // A tag change (div <-> details, i.e. running -> completed) is a genuine
    // transition and falls through to the old remove/insert path.
    var canPatchInPlace = _memdaRenderBoundsEnabled() && existing && existing.tagName === panel.tagName;
    if (!canPatchInPlace && existing) existing.remove();
    var host = currentMemdaResponseHost(id) || messagesArea;
    var empty = host.querySelector('.memda-turn-empty');
    if (empty) empty.remove();
    var thinkingAssistant = ws._currentAssistant; var thinkingFrag = window.CTM_MEMDA_THINKING_BLOCKS === false ? null : sessionRuntimeHelpers().buildThinkingFragment(thinkingAssistant && thinkingAssistant.segments, { expanded: true, reasoningStateCopy: reasoningStateCopy, cache: thinkingAssistant ? (thinkingAssistant._thinkingCache || (thinkingAssistant._thinkingCache = {})) : null, renderBody: function(text) { return renderMarkdownMessageBody(text, id || '', 'memda-reasoning-block-body'); } }); sessionRuntimeHelpers().applyLiveThinkingHost(host, id, thinkingFrag, '.memda-live-activity, .memda-thinking');
    var thinking = host.querySelector('.memda-thinking');
    if (canPatchInPlace) {
      panel.id = existing.id;
      _morphLiveActivityPanel(existing, panel);
      if (thinking) { host.insertBefore(existing, thinking); } else { host.appendChild(existing); }
    } else {
      panel.id = 'memda-live-activity-' + id;
      if (thinking) { host.insertBefore(panel, thinking); } else { host.appendChild(panel); }
    }
    updateLatestTurnResponseSummaryForLiveActivity(id, ws);
    scrollToBottom(messagesArea, { force: wasNearBottom });
  }

  function refreshLiveNarration(messagesArea, id, ws) {
    if (!messagesArea || !ws) return;
    var assistant = ws._currentAssistant;
    var liveRows = assistant && Array.isArray(assistant.liveNarrations)
      ? assistant.liveNarrations
      : (assistant && assistant.liveNarration ? [assistant.liveNarration] : []);
    var host = currentMemdaResponseHost(id) || messagesArea;
    var thinkingRef = host.querySelector('.memda-thinking') || null;

    if (!_memdaRenderBoundsEnabled()) {
      var existingOld = messagesArea.querySelectorAll('.memda-live-narration[data-live-session="' + id + '"]');
      for (var oldIndex = 0; oldIndex < existingOld.length; oldIndex++) existingOld[oldIndex].remove();
      liveRows.forEach(function(live, index) {
        if (!String(live && live.text || '').length) return;
        var bubble = document.createElement('div');
        bubble.id = 'memda-live-narration-' + id + '-' + index;
        bubble.dataset.liveSession = id;
        bubble.dataset.messageId = live.messageId || '';
        bubble.className = 'memda-turn-narration substantive memda-live-narration';
        bubble.setAttribute('role', 'status');
        bubble.setAttribute('aria-live', 'polite');
        bubble.textContent = live.text;
        host.insertBefore(bubble, thinkingRef);
      });
      return;
    }

    // update the bubble for each row in place — same node identity across
    // deltas — instead of remove+recreate on every text_delta. Only create or
    // remove a bubble on a genuine appearance/disappearance of that row.
    var keepIds = {};
    for (var index = 0; index < liveRows.length; index++) {
      var live = liveRows[index];
      var text = String(live && live.text || '');
      if (!text.length) continue;
      var bubbleId = 'memda-live-narration-' + id + '-' + index;
      keepIds[bubbleId] = true;
      var messageId = live.messageId || '';
      var bubble = document.getElementById(bubbleId);
      if (bubble && bubble.classList && bubble.classList.contains('memda-live-narration')) {
        if (bubble.dataset.messageId !== messageId) bubble.dataset.messageId = messageId;
        if (bubble.textContent !== text) bubble.textContent = text;
      } else {
        bubble = document.createElement('div');
        bubble.id = bubbleId;
        bubble.dataset.liveSession = id;
        bubble.dataset.messageId = messageId;
        bubble.className = 'memda-turn-narration substantive memda-live-narration';
        bubble.setAttribute('role', 'status');
        bubble.setAttribute('aria-live', 'polite');
        bubble.textContent = text;
      }
      host.insertBefore(bubble, thinkingRef);
    }
    var existing = messagesArea.querySelectorAll('.memda-live-narration[data-live-session="' + id + '"]');
    for (var e = 0; e < existing.length; e++) {
      if (!keepIds[existing[e].id]) existing[e].remove();
    }
  }

  // Pretty-print tool output: if it parses as JSON, format with 2-space
  // indent (max 6KB so a giant glob result doesn't blow up the DOM); else
  // return as-is. Truncates with a tail marker for very large outputs.
  function _formatToolOutput(raw) {
    if (typeof raw !== 'string' || !raw) return raw || '';
    var trimmed = raw.trim();
    var first = trimmed.charAt(0);
    if (first === '{' || first === '[') {
      try {
        var obj = JSON.parse(trimmed);
        var pretty = JSON.stringify(obj, null, 2);
        if (pretty.length > 6000) {
          return pretty.slice(0, 6000) + '\n…[truncated, ' + (pretty.length - 6000) + ' more chars]';
        }
        return pretty;
      } catch (_) { /* fall through */ }
    }
    if (raw.length > 6000) {
      return raw.slice(0, 6000) + '\n…[truncated, ' + (raw.length - 6000) + ' more chars]';
    }
    return raw;
  }

  function summarizeToolNames(toolCalls) {
    var names = [];
    for (var i = 0; i < toolCalls.length; i++) {
      var name = toolCalls[i] && (toolCalls[i].name || toolCalls[i].tool);
      name = displayToolName(name);
      if (name && names.indexOf(name) === -1) names.push(name);
      if (names.length >= 4) break;
    }
    var summary = names.join(', ');
    if (toolCalls.length > names.length) summary += (summary ? ', ' : '') + '+' + (toolCalls.length - names.length);
    return summary || 'Completed activity';
  }

  // For the group's collapsed header: show the first call's operative arg so
  // the user has signal without expanding. Falls back to the name list.
  function summarizeToolGroup(toolCalls) {
    if (!toolCalls || !toolCalls.length) return 'Completed activity';
    var first = toolCalls[0] || {};
    for (var i = 0; i < toolCalls.length; i++) {
      var candidate = toolCalls[i] || {};
      var candidateName = candidate.name || candidate.tool || '';
      if (candidateName && candidateName !== 'think') {
        first = candidate;
        break;
      }
    }
    var firstName = first.name || first.tool || '';
    if (firstName === 'memda_service' && first.summary) {
      var waitRest = toolCalls.length - 1;
      return displayToolName(firstName) + ': ' + first.summary + (waitRest > 0 ? '  · +' + waitRest + ' more' : '');
    }
    var firstArgPreview = first.args ? summarizeArgs(first.args, firstName) : '';
    if (firstArgPreview && firstName) {
      var rest = toolCalls.length - 1;
      return displayToolName(firstName) + ': ' + firstArgPreview + (rest > 0 ? '  · +' + rest + ' more' : '');
    }
    return summarizeToolNames(toolCalls);
  }

  function renderToolGroup(toolCalls) {
    var group = document.createElement('div');
    group.className = 'memda-tool-group';
    group.dataset.expanded = 'false';

    var header = document.createElement('button');
    header.type = 'button';
    header.className = 'memda-tool-group-header';
    header.setAttribute('aria-expanded', 'false');

    var arrow = document.createElement('span');
    arrow.className = 'memda-tool-group-arrow';
    arrow.textContent = '\u25B6';
    header.appendChild(arrow);

    var title = document.createElement('span');
    title.className = 'memda-tool-group-title';
    title.textContent = toolCalls.length + (toolCalls.length === 1 ? ' activity' : ' activities');
    header.appendChild(title);

    // Compose a summary that is informative even when collapsed: the
    // first call's tool + arg preview, plus a count of remaining tools.
    var summary = document.createElement('span');
    summary.className = 'memda-tool-group-summary';
    summary.textContent = summarizeToolGroup(toolCalls);
    header.appendChild(summary);

    var status = document.createElement('span');
    status.className = 'memda-tool-group-status';
    var hasError = toolCalls.some(function(tc) { return tc && tc.status === 'error'; });
    if (hasError) {
      status.textContent = 'Errors';
      status.classList.add('error');
      header.appendChild(status);
    }
    // Success state: drop the "Completed" pill — the count + arrow is enough.

    var body = document.createElement('div');
    body.className = 'memda-tool-group-body';
    for (var i = 0; i < toolCalls.length; i++) {
      body.appendChild(renderToolCard(toolCalls[i]));
    }

    header.onclick = function() {
      var expanded = group.dataset.expanded !== 'true';
      group.dataset.expanded = expanded ? 'true' : 'false';
      header.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    };

    group.appendChild(header);
    group.appendChild(body);
    return group;
  }

  function summarizeArgs(args, toolName) {
    if (args == null) return '';
    if (typeof args === 'string') {
      return args.length > 80 ? args.slice(0, 80) + '…' : args;
    }
    if (typeof args !== 'object') return '';
    var name = (toolName || '').toLowerCase();
    var pick = function(s) {
      if (typeof s !== 'string') return '';
      return s.length > 80 ? s.slice(0, 80) + '…' : s;
    };
    try {
      // Smart per-tool previews — show the operative argument so users can
      // skim what the agent actually did without expanding every card.
      if (name === 'run_shell' || name === 'shell' || name === 'bash') {
        if (args.command) return pick(String(args.command));
        if (Array.isArray(args.cmd)) return pick(args.cmd.join(' '));
      }
      if (name === 'read_file' || name === 'read' || name === 'cat') {
        if (args.path) return pick(args.path);
        if (args.file_path) return pick(args.file_path);
      }
      if (name === 'glob') {
        if (args.pattern) return pick(args.pattern);
        if (args.path) return pick(args.path);
      }
      if (name === 'grep_files' || name === 'grep') {
        var p = args.pattern || args.query || '';
        var loc = args.path || args.glob || '';
        if (p && loc) return pick('"' + p + '" in ' + loc);
        if (p) return pick(p);
      }
      if (name === 'edit_file' || name === 'write_file' || name === 'edit' || name === 'write') {
        if (args.path) return pick(args.path);
        if (args.file_path) return pick(args.file_path);
      }
      if (name === 'list_directory' || name === 'ls') {
        if (args.path) return pick(args.path);
      }
      if (name === 'think') {
        var t = args.thought || args.text || '';
        if (t) return pick(String(t));
      }
      if (name === 'search_memories') {
        if (args.query) return pick('“' + args.query + '”');
      }
      if (name === 'skill_loaded') {
        if (args.skill_name) return pick(String(args.skill_name));
        if (args.skill) return pick(String(args.skill));
      }
      if (name === 'memda_service') return '';
      // Fallback: pick the first scalar value, then JSON
      for (var k in args) {
        if (Object.prototype.hasOwnProperty.call(args, k)) {
          var v = args[k];
          if (typeof v === 'string' && v) return pick(v);
          if (typeof v === 'number' || typeof v === 'boolean') return String(v);
        }
      }
      var s = JSON.stringify(args);
      return s.length > 80 ? s.slice(0, 80) + '…' : s;
    } catch (e) { return ''; }
  }

  // Extract a compact duration label from result_summary or duration_ms.
  // Server emits "Completed in 379ms" / "Done thinking" / "Found N results …" —
  // we want just the time component. Falls back to '' for non-time summaries.
  function _extractDurationLabel(tc) {
    if (!tc) return '';
    var s = tc.result_summary || tc.summary || '';
    if (typeof s === 'string') {
      var m = s.match(/(\d+(?:\.\d+)?)\s*(ms|s|m)\b/i);
      if (m) {
        var n = parseFloat(m[1]);
        var unit = m[2].toLowerCase();
        if (unit === 'ms') {
          if (n < 1000) return 'took ' + Math.round(n) + ' ms';
          return 'took ' + (n / 1000).toFixed(n < 10000 ? 1 : 0) + ' s';
        }
        return 'took ' + m[1] + (unit === 'm' ? '' : ' ') + m[2];
      }
    }
    if (typeof tc.duration_ms === 'number') {
      var d = tc.duration_ms;
      if (d < 1000) return 'took ' + Math.round(d) + ' ms';
      return 'took ' + (d / 1000).toFixed(d < 10000 ? 1 : 0) + ' s';
    }
    return '';
  }

  // Delegate id/name extraction to the canonical tool-state machine (the same
  // module the server projections use) so client and server never disagree.
  var TS = (typeof window !== 'undefined' && window.CTMToolState) || null;
  function toolEventId(ev) {
    return (TS ? TS.toolEventId(ev) : (ev && (ev.id || ev.tool_call_id || ev.toolCallId))) || '';
  }

  function toolEventName(ev) {
    return (TS ? TS.toolEventName(ev) : (ev && (ev.tool || ev.name))) || 'tool';
  }

  function upsertLiveToolCall(toolCalls, ev, eventTimestamp) {
    var id = toolEventId(ev);
    var name = toolEventName(ev);
    var incoming = normalizeToolCall({
      id: id,
      name: name,
      tool: name,
      summary: ev.summary || '',
      args: ev.args != null ? ev.args : ev.input,
      status: TS ? TS.toLegacyToolStatus(TS.nextStatus('', ev)) : 'working',
      output: '',
      startedAt: eventTimestamp,
      timestamp: eventTimestamp,
    });
    if (id) incoming.id = id;
    var existingIndex = -1;
    if (id) {
      for (var index = toolCalls.length - 1; index >= 0; index--) {
        if (String(toolCalls[index] && toolCalls[index].id || '') === String(id)) {
          existingIndex = index;
          break;
        }
      }
    }
    if (existingIndex < 0) {
      toolCalls.push(incoming);
      return { toolCall: incoming, added: true, becameRenderable: isRenderableToolCall(incoming) };
    }

    var existing = toolCalls[existingIndex];
    var wasRenderable = isRenderableToolCall(existing);
    if (name && name !== 'tool') {
      existing.name = name;
      existing.tool = name;
    }
    if (incoming.summary) existing.summary = incoming.summary;
    if (incoming.args != null) existing.args = incoming.args;
    existing.status = TS
      ? TS.toLegacyToolStatus(TS.nextStatus(existing.status || '', ev))
      : (existing.status || incoming.status || 'working');
    if (!existing.startedAt) existing.startedAt = incoming.startedAt;
    if (!existing.timestamp) existing.timestamp = incoming.timestamp;
    return {
      toolCall: existing,
      added: false,
      becameRenderable: !wasRenderable && isRenderableToolCall(existing),
    };
  }

  function liveToolActionState(toolCall, eventTimestamp) {
    if (!isRenderableToolCall(toolCall)) return null;
    if (isThinkToolCall(toolCall)) return null;
    if (toolCall.status && toolCall.status !== 'working' && toolCall.status !== 'awaiting_permission') {
      return null;
    }
    var name = displayToolName(toolCall.name || toolCall.tool || '') || 'tool';
    return {
      kind: 'action',
      state: 'tool_action',
      label: toolStatusLabel(toolCall) + ' ' + name,
      toolCallId: toolCall.id || '',
      timestamp: eventTimestamp,
    };
  }

  function latestLiveToolActionState(toolCalls, eventTimestamp) {
    for (var index = (toolCalls || []).length - 1; index >= 0; index--) {
      var toolCall = toolCalls[index];
      var action = liveToolActionState(
        toolCall,
        toolCall && (toolCall.timestamp || toolCall.startedAt) || eventTimestamp
      );
      if (action) return action;
    }
    return null;
  }

  function findToolCallIndexForResult(toolCalls, ev) {
    if (!toolCalls || !toolCalls.length) return -1;
    var resultId = toolEventId(ev);
    if (resultId) {
      for (var i = toolCalls.length - 1; i >= 0; i--) {
        if (toolCalls[i].id === resultId) return i;
      }
    }
    // An open card is one not yet terminal: 'working' OR 'awaiting_permission'.
    function isOpen(tc) { return tc && (tc.status === 'working' || tc.status === 'awaiting_permission'); }
    var resultName = toolEventName(ev);
    for (var j = toolCalls.length - 1; j >= 0; j--) {
      if (isOpen(toolCalls[j]) && (toolCalls[j].name || toolCalls[j].tool) === resultName) return j;
    }
    for (var k = toolCalls.length - 1; k >= 0; k--) {
      if (isOpen(toolCalls[k])) return k;
    }
    return toolCalls.length - 1;
  }

  // ---------- permission card ----------
  // Inline middot used to separate title · folder · N msgs on the header row.
  function _metaSeparator() {
    var sep = document.createElement('span');
    sep.className = 'session-meta-sep';
    sep.setAttribute('aria-hidden', 'true');
    sep.textContent = '·';
    return sep;
  }
  // Last path segment for compact display (the full path stays on hover + in
  // the edit picker). Handles trailing slashes and both separators.
  function _cwdDisplayName(p) {
    if (!p) return '';
    var s = String(p).replace(/[\/\\]+$/, '');
    var parts = s.split(/[\/\\]/);
    return parts[parts.length - 1] || s;
  }
  function _cwdLabelTitle(p) {
    return p
      ? p + " — click to change this session's working directory"
      : "Click to set this session's working directory";
  }

  function _workspaceSlug(value, fallback) {
    var raw = String(value || '').trim();
    var slug = raw
      .replace(/^refs\/heads\//, '')
      .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .replace(/-{2,}/g, '-')
      .slice(0, 56)
      .replace(/^-+|-+$/g, '');
    return slug || fallback || 'worktree';
  }

  function _workspaceNameForSession(sessionId, targetPath) {
    var s = state && state.sessions ? state.sessions.get(sessionId) : null;
    var title = (s && (s.label || s.title || s.displayTitle)) || '';
    if (title) return _workspaceSlug(title, 'worktree');
    var clean = String(targetPath || '').replace(/[\/\\]+$/, '');
    var base = clean.split(/[\/\\]/).pop() || '';
    return _workspaceSlug(base || sessionId, 'worktree');
  }

  function _workspaceNamespaceForSession(sessionId) {
    var s = state && state.sessions ? state.sessions.get(sessionId) : null;
    var raw = String((s && (s.type || s.agentType || s.provider || s.source)) || '').toLowerCase();
    return raw.indexOf('claude') >= 0 ? 'claude' : 'memda';
  }

  function _workspaceHeaders() {
    var headers = { 'Content-Type': 'application/json' };
    if (state && state.token) headers.Authorization = 'Bearer ' + state.token;
    return headers;
  }

  function _postSessionWorkspace(sessionId, payload) {
    return fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/workspace', {
      method: 'POST',
      headers: _workspaceHeaders(),
      body: JSON.stringify(payload || {})
    }).then(function(resp) {
      return resp.json().catch(function() { return {}; }).then(function(body) {
        if (!resp.ok || body.ok === false) {
          throw new Error(body.error || ('Workspace update failed: HTTP ' + resp.status));
        }
        return body;
      });
    });
  }

  function _setWorkspaceDialogStatus(el, text, tone) {
    if (!el) return;
    el.textContent = text || '';
    el.className = 'session-workspace-status' + (tone ? ' ' + tone : '');
  }

  function openSessionWorkspaceDialog(sessionId, current, onApplied) {
    if (typeof initStoragePathPickers === 'function') initStoragePathPickers();

    var overlay = document.createElement('div');
    overlay.className = 'session-workspace-modal-backdrop';
    overlay.tabIndex = -1;

    var dialog = document.createElement('div');
    dialog.className = 'session-workspace-modal';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'session-workspace-title-' + sessionId);

    var title = document.createElement('h2');
    title.id = 'session-workspace-title-' + sessionId;
    title.textContent = 'Change Working Directory';

    var form = document.createElement('form');
    form.className = 'session-workspace-form';

    var pickerId = 'session-workspace-path-' + sessionId;
    var picker = document.createElement('div');
    picker.className = 'ns-path-picker session-workspace-picker';
    picker.setAttribute('data-storage-path-picker', pickerId);

    var pathLabel = document.createElement('label');
    pathLabel.className = 'session-workspace-label';
    pathLabel.setAttribute('for', pickerId);
    pathLabel.textContent = 'Project directory';

    var row = document.createElement('div');
    row.className = 'ns-path-input-row';
    var input = document.createElement('input');
    input.type = 'text';
    input.id = pickerId;
    input.value = current || '';
    input.placeholder = '/path/to/project';
    input.autocomplete = 'off';
    input.setAttribute('autocorrect', 'off');
    input.setAttribute('autocapitalize', 'off');
    input.setAttribute('spellcheck', 'false');
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');
    input.setAttribute('aria-controls', pickerId + '-suggestions');
    var hotkey = document.createElement('span');
    hotkey.className = 'ns-path-hotkey';
    hotkey.textContent = 'Search paths';
    row.appendChild(input);
    row.appendChild(hotkey);

    var validation = document.createElement('div');
    validation.className = 'ns-path-validation';
    validation.id = pickerId + '-statusline';
    validation.setAttribute('aria-live', 'polite');
    var menu = document.createElement('div');
    menu.className = 'ns-path-suggestions hidden';
    menu.id = pickerId + '-suggestions';
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', 'Project folder suggestions');
    picker.appendChild(row);
    picker.appendChild(validation);
    picker.appendChild(menu);

    var worktreeToggle = document.createElement('label');
    worktreeToggle.className = 'session-workspace-toggle';
    var worktreeCheckbox = document.createElement('input');
    worktreeCheckbox.type = 'checkbox';
    worktreeCheckbox.className = 'session-workspace-worktree-checkbox';
    var toggleText = document.createElement('span');
    toggleText.textContent = 'Create or reuse a dedicated worktree for this session';
    worktreeToggle.appendChild(worktreeCheckbox);
    worktreeToggle.appendChild(toggleText);

    var worktreeFields = document.createElement('div');
    worktreeFields.className = 'session-workspace-worktree-fields';
    var nameLabel = document.createElement('label');
    nameLabel.className = 'session-workspace-label';
    nameLabel.textContent = 'Worktree branch';
    var nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'session-workspace-branch-input';
    nameInput.value = _workspaceNameForSession(sessionId, current);
    nameInput.disabled = true;
    var nameEdited = false;
    nameLabel.appendChild(nameInput);
    var baseLabel = document.createElement('label');
    baseLabel.className = 'session-workspace-label';
    baseLabel.textContent = 'Base ref';
    var baseInput = document.createElement('input');
    baseInput.type = 'text';
    baseInput.className = 'session-workspace-base-input';
    baseInput.value = 'HEAD';
    baseInput.disabled = true;
    baseLabel.appendChild(baseInput);
    worktreeFields.appendChild(nameLabel);
    worktreeFields.appendChild(baseLabel);

    var status = document.createElement('div');
    status.className = 'session-workspace-status';
    status.setAttribute('aria-live', 'polite');

    var actions = document.createElement('div');
    actions.className = 'session-workspace-actions';
    var cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'session-workspace-secondary';
    cancel.textContent = 'Cancel';
    var apply = document.createElement('button');
    apply.type = 'submit';
    apply.className = 'session-workspace-primary';
    apply.textContent = 'Use Directory';
    actions.appendChild(cancel);
    actions.appendChild(apply);

    function refreshModeText() {
      var usingWorktree = !!worktreeCheckbox.checked;
      if (usingWorktree && !nameEdited) {
        nameInput.value = _workspaceNameForSession(sessionId, input.value);
      }
      nameInput.disabled = !usingWorktree;
      baseInput.disabled = !usingWorktree;
      apply.textContent = usingWorktree ? 'Create Worktree' : 'Use Directory';
      _setWorkspaceDialogStatus(status, usingWorktree
        ? 'CTM will create or reuse a worktree, then bind future turns to that worktree.'
        : 'CTM will bind future turns directly to this directory. No worktree will be created.',
        usingWorktree ? 'info' : '');
    }

    worktreeCheckbox.addEventListener('change', refreshModeText);
    nameInput.addEventListener('input', function() {
      nameEdited = true;
    });
    input.addEventListener('input', function() {
      if (!nameEdited) nameInput.value = _workspaceNameForSession(sessionId, input.value);
    });

    form.appendChild(pathLabel);
    form.appendChild(picker);
    form.appendChild(worktreeToggle);
    form.appendChild(worktreeFields);
    form.appendChild(status);
    form.appendChild(actions);
    dialog.appendChild(title);
    dialog.appendChild(form);
    overlay.appendChild(dialog);

    function close() {
      overlay.remove();
      document.removeEventListener('keydown', onKeyDown);
    }
    function onKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    }
    overlay.addEventListener('mousedown', function(e) {
      if (e.target === overlay) close();
    });
    cancel.addEventListener('click', close);
    document.addEventListener('keydown', onKeyDown);

    form.addEventListener('submit', function(e) {
      e.preventDefault();
      var targetPath = String(input.value || '').trim();
      if (!targetPath) {
        _setWorkspaceDialogStatus(status, 'Choose a project directory first.', 'error');
        input.focus();
        return;
      }
      var usingWorktree = !!worktreeCheckbox.checked;
      var payload = {
        mode: usingWorktree ? 'create_worktree' : 'link_existing',
        targetPath: targetPath,
        restartPolicy: 'next_turn',
        namespace: _workspaceNamespaceForSession(sessionId)
      };
      if (usingWorktree) {
        payload.worktreeName = String(nameInput.value || '').trim();
        payload.baseRef = String(baseInput.value || '').trim() || 'HEAD';
      }
      apply.disabled = true;
      cancel.disabled = true;
      input.disabled = true;
      worktreeCheckbox.disabled = true;
      nameInput.disabled = true;
      baseInput.disabled = true;
      _setWorkspaceDialogStatus(status, usingWorktree ? 'Creating worktree...' : 'Updating session directory...', 'info');
      _postSessionWorkspace(sessionId, payload)
        .then(function(data) {
          var nextCwd = data && data.workspace && data.workspace.cwd ? data.workspace.cwd : targetPath;
          var s = state && state.sessions ? state.sessions.get(sessionId) : null;
          if (s) {
            s.meta = s.meta || {};
            s.meta.cwd = nextCwd;
            s.cwd = nextCwd;
          }
          if (typeof onApplied === 'function') onApplied(nextCwd);
          if (typeof toast === 'function') {
            toast(usingWorktree ? 'Worktree ready' : 'Working directory updated', { type: 'success', duration: 2000 });
          }
          close();
        })
        .catch(function(err) {
          apply.disabled = false;
          cancel.disabled = false;
          input.disabled = false;
          worktreeCheckbox.disabled = false;
          refreshModeText();
          _setWorkspaceDialogStatus(status, err && err.message ? err.message : 'Workspace update failed', 'error');
          if (typeof toast === 'function') toast(err && err.message ? err.message : 'Workspace update failed', { type: 'error', key: 'memda-workspace-update-failed:' + sessionId, sessionId: sessionId });
        });
    });

    document.body.appendChild(overlay);
    refreshModeText();
    setTimeout(function() {
      input.focus();
      input.select();
    }, 0);
  }

  // Editable working-directory control for the session header. Clicking the
  // path opens a workspace dialog. The default action is direct directory binding;
  // worktree creation is explicit and optional.
  function renderSessionCwdControl(sessionId, cwd) {
    var wrap = document.createElement('span');
    wrap.className = 'session-cwd';
    var current = cwd || '';
    // Folder icon as an explicit "click to change directory" cue (the basename
    // alone reads as plain text). Same click target as the label → beginEdit.
    var icon = document.createElement('span');
    icon.className = 'session-cwd-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none">'
      + '<path d="M1.6 4.4c0-.6.5-1 1-1H6l1.5 1.6h5.9c.6 0 1 .4 1 1V12c0 .6-.4 1-1 1H2.6c-.5 0-1-.4-1-1V4.4Z"'
      + ' stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>';
    var label = document.createElement('span');
    label.className = 'session-cwd-label' + (current ? '' : ' session-cwd-empty');
    label.textContent = current ? _cwdDisplayName(current) : 'Set working directory';
    label.title = _cwdLabelTitle(current);
    label.tabIndex = 0;
    wrap.appendChild(icon);
    wrap.appendChild(label);

    function restore() {
      wrap.replaceChildren();
      label.textContent = current ? _cwdDisplayName(current) : 'Set working directory';
      label.title = _cwdLabelTitle(current);
      label.className = 'session-cwd-label' + (current ? '' : ' session-cwd-empty');
      wrap.appendChild(icon);
      wrap.appendChild(label);
    }
    function beginEdit() {
      openSessionWorkspaceDialog(sessionId, current, function(nextCwd) {
        current = nextCwd || current;
        restore();
      });
    }
    label.addEventListener('click', beginEdit);
    icon.addEventListener('click', beginEdit);
    label.addEventListener('keydown', function(e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); beginEdit(); }
    });
    return wrap;
  }

  // Canonical action button definitions, keyed by the option name the server
  // sends in `approvalOptions`. Schema-v2 intents are authoritative; the
  // top-level field is a transport copy retained for old events. Render only
  // those actions (e.g. destructive asks send ['allow_once','deny'] — no
  // "always" escalation offered). Legacy schema-v1 events without a decision
  // list retain the historical four-action fallback.
  var PERMISSION_ACTION_DEFS = {
    allow_once: { action: 'allow_once', label: 'Allow once', kind: 'primary' },
    allow_always_project: { action: 'allow_always_project', label: 'Always in project' },
    allow_always_user: { action: 'allow_always_user', label: 'Always for me' },
    deny: { action: 'deny', label: 'Deny', kind: 'danger' },
  };
  var PERMISSION_ACTIONS_DEFAULT = [
    PERMISSION_ACTION_DEFS.allow_once,
    PERMISSION_ACTION_DEFS.allow_always_project,
    PERMISSION_ACTION_DEFS.allow_always_user,
    PERMISSION_ACTION_DEFS.deny,
  ];
  var permissionStateById = new Map();
  var terminalPermissionOverlay = null;
  function permissionOutcomeOverlay() {
    if (!terminalPermissionOverlay) terminalPermissionOverlay = sessionRuntimeHelpers().createPermissionOutcomeOverlay({
      permissionStateById: permissionStateById,
      renderCard: renderPermissionCardForHistory, currentResponseHost: currentMemdaResponseHost,
      markResolved: markPermissionCardResolved, markExpired: markPermissionCardExpired,
      terminalCopy: permissionTerminalCopy,
    });
    return terminalPermissionOverlay;
  }

  function permissionViewModel(source) {
    source = source || {};
    var intent = source.intent && typeof source.intent === 'object' ? { ...source.intent } : {};
    var actions = permissionCardActions(source).map(function(action) { return action.action; });
    var ctmViewSessionId = intent.ctmViewSessionId || intent.ctmSessionId || source.ctmViewSessionId || source.ctmSessionId || '';
    var providerTurnId = intent.providerTurnId || intent.turnId || source.providerTurnId || source.turnId || '';
    return {
      schemaVersion: Number(source.schemaVersion || source.schema_version || 1),
      requestId: source.permId || source.requestId || '',
      allowedActions: actions,
      reasonText: source.reasonText || source.reason || 'Requires approval',
      reasonCode: source.reasonCode || source.reason_code || '',
      state: source.state || 'awaiting_user',
      stateRevision: Math.max(1, Number(source.stateRevision || source.state_revision || 1) || 1),
      identities: {
        ctmViewSessionId: ctmViewSessionId,
        memdaSessionId: intent.memdaSessionId || source.memdaSessionId || '',
        providerTurnId: providerTurnId,
        runtimeTurnId: intent.runtimeTurnId || source.runtimeTurnId || '',
        toolCallId: intent.toolCallId || source.toolCallId || '',
      },
      intent: intent,
    };
  }

  function rememberPermissionState(sessionId, source) {
    var model = permissionViewModel(source);
    if (!model.requestId) return null;
    var previous = permissionStateById.get(model.requestId) || {};
    var next = Object.assign({}, previous, model, {
      sessionId: sessionId || previous.sessionId || model.identities.ctmViewSessionId || '',
      source: Object.assign({}, previous.source || {}, source || {}),
      attempts: previous.attempts || {},
    });
    if (Number(previous.stateRevision || 0) > Number(model.stateRevision || 0)) {
      next.state = previous.state;
      next.stateRevision = previous.stateRevision;
    }
    // 'submitting'/'forwarding' are LOCAL, client-owned in-flight states:
    // they exist only between the click and the server's answer, so no source
    // event can carry them. permissionViewModel re-derives `state` from the
    // (unchanged) task metadata every time the WORK bar re-renders, and
    // dispatchPermissionResolution re-renders synchronously right after setting
    // 'submitting' — so without this guard the click's own repaint immediately
    // clobbered it back to 'awaiting_user'. The button never showed "Submitting…",
    // and dispatchPermissionResolution's own `entry.state` re-entry guard stopped
    // blocking a second click. Server truth still wins: a genuinely newer
    // stateRevision overwrites the local state via the branch above.
    if (['submitting', 'forwarding'].includes(previous.state)
      && Number(model.stateRevision || 0) <= Number(previous.stateRevision || 0)) {
      next.state = previous.state;
      next.selectedAction = previous.selectedAction || next.selectedAction;
      next.resolutionId = previous.resolutionId || next.resolutionId;
      next.stateRevision = previous.stateRevision;
    }
    permissionStateById.set(model.requestId, next);
    return next;
  }

  function permissionCardActions(ev) {
    var schemaVersion = Number(ev.schemaVersion || ev.schema_version || 1);
    var intent = ev.intent && typeof ev.intent === 'object' ? ev.intent : null;
    var options = intent && Array.isArray(intent.approvalOptions)
      ? intent.approvalOptions
      : (Array.isArray(ev.approvalOptions) ? ev.approvalOptions : []);
    if (!options.length) {
      if (schemaVersion >= 2) return [];
      // sandbox_retry denials (ev.sandboxDenial truthy) carry pre-shaped
      // {action,label} button objects in approvalOptions, not option-name
      // strings — an empty/absent list there just means "deny only".
      return ev.sandboxDenial ? [PERMISSION_ACTION_DEFS.deny] : PERMISSION_ACTIONS_DEFAULT;
    }
    var mapped = [];
    for (var i = 0; i < options.length; i++) {
      var opt = options[i];
      if (opt && typeof opt === 'object') {
        // Already a button definition (e.g. sandbox_retry's approval_options).
        mapped.push(opt);
      } else if (PERMISSION_ACTION_DEFS[opt]) {
        // Option-name string (e.g. destructive-ask approvalOptions:
        // ['allow_once','deny']) — map to the canonical button definition.
        mapped.push(PERMISSION_ACTION_DEFS[opt]);
      }
    }
    if (!mapped.length) return schemaVersion >= 2 ? [] : PERMISSION_ACTIONS_DEFAULT;
    if (!mapped.some(function(a) { return a.action === 'deny'; })) {
      mapped = mapped.concat([PERMISSION_ACTION_DEFS.deny]);
    }
    return mapped;
  }

  function permissionReplyIdentity(source, action) {
    var intent = source && source.intent;
    if (!intent || Number(source.schemaVersion || source.schema_version || 1) < 2) return {};
    var requestId = source.permId || source.requestId || '';
    var entry = permissionStateById.get(requestId) || rememberPermissionState('', source);
    var actionKey = String(action || 'allow_once');
    var stableId = entry && entry.attempts[actionKey];
    if (!stableId) {
      stableId = (window.crypto && typeof window.crypto.randomUUID === 'function')
        ? window.crypto.randomUUID()
        : ('resolution_' + Date.now() + '_' + Math.random().toString(16).slice(2));
      if (entry) entry.attempts[actionKey] = stableId;
    }
    return {
      schemaVersion: 2,
      resolutionId: stableId,
      expectedStateRevision: Number(entry && entry.stateRevision || source.stateRevision || source.state_revision || 1),
      expected: {
        intentHash: intent.intentHash,
        revision: intent.revision,
        permissionContextId: intent.permissionContextId,
        ctmSessionId: intent.ctmViewSessionId || intent.ctmSessionId,
        memdaSessionId: intent.memdaSessionId,
        turnId: intent.providerTurnId || intent.turnId,
        toolCallId: intent.toolCallId,
        actionHash: intent.actionHash,
        planHash: intent.planHash,
      },
    };
  }

  function dispatchPermissionResolution(sessionId, source, action) {
    var entry = rememberPermissionState(sessionId, source);
    if (!entry || ['submitting', 'forwarding', 'resolved', 'denied', 'expired'].includes(entry.state)) return false;
    if (!entry.allowedActions.includes(action)) return false;
    var identity = permissionReplyIdentity(entry.source, action);
    var payload = Object.assign({
      type: 'memda-permission-response',
      id: entry.sessionId,
      sessionId: entry.sessionId,
      permId: entry.requestId,
      requestId: entry.requestId,
      permissionContextId: entry.source.permissionContextId || entry.source.permission_context_id || '',
      toolCallId: entry.source.toolCallId || entry.source.tool_call_id || '',
      turnId: entry.source.turnId || entry.source.turn_id || '',
      decision: action,
      action: action,
      sandboxAction: entry.source.sandboxDenial ? action : '',
      command: entry.source.command || '',
      tool: entry.source.tool || 'run_shell',
    }, identity);
    entry.state = 'submitting';
    entry.selectedAction = action;
    entry.resolutionId = identity.resolutionId || '';
    renderWorkBar(entry.sessionId);

    if (Number(payload.schemaVersion || 1) >= 2 && window.CTMPermissionTransport
        && typeof window.CTMPermissionTransport.resolve === 'function') {
      window.CTMPermissionTransport.resolve(payload).then(function(receipt) {
        var semanticStatus = receipt && receipt.state === 'denied' ? 'denied'
          : (receipt && receipt.state === 'resolved' ? 'resolved'
            : (receipt && receipt.state === 'expired' ? 'expired'
              : (receipt && receipt.state === 'forwarding' ? 'forwarding' : 'stale')));
        handlePermissionAck(Object.assign({ id: entry.sessionId, permId: entry.requestId }, receipt || {}, {
          status: semanticStatus,
        }));
      }).catch(function(error) {
        if (error && error.receipt) {
          var receipt = error.receipt;
          handlePermissionAck(Object.assign({ id: entry.sessionId, permId: entry.requestId }, receipt, {
            status: receipt.state === 'expired' ? 'expired' : 'stale',
          }));
          return;
        }
        handlePermissionAck({
          id: entry.sessionId, permId: entry.requestId, status: 'error', state: 'error',
          code: error && error.code || 'permission_transport_unavailable', retryable: true,
        });
      });
      return true;
    }
    if (!send(payload)) {
      handlePermissionAck({
        id: entry.sessionId, permId: entry.requestId, status: 'error', state: 'error',
        code: 'permission_transport_unavailable', retryable: true,
      });
      return false;
    }
    return true;
  }

  // a missing shared primitive used to throw here and abort the WHOLE
  // render pass: every other message in the same turn silently vanished with
  // it. Degrade to a plain, honest placeholder (still carrying the card id
  // so a later ack can still find and update it) and let the caller's render
  // pass continue instead.
  function degradedPermissionCard(ev) {
    var card = document.createElement('section');
    card.className = 'memda-perm-card memda-perm-card-degraded';
    card.id = 'memda-perm-' + (ev && ev.permId || '');
    card.dataset.status = 'pending';
    var text = document.createElement('div');
    text.className = 'memda-perm-detail';
    text.textContent = 'Approval pending — reload to review and respond.';
    card.appendChild(text);
    return card;
  }

  function renderPermissionCard(sessionId, ev) {
    if (permissionManagedInWorkBar(sessionId, ev && ev.permId)) {
      return compactPermissionAudit(ev, 'Approval controls are in WORK.');
    }
    var sharedPrimitives = window.AgentUIPrimitives;
    if (!sharedPrimitives || typeof sharedPrimitives.createApprovalCard !== 'function') {
      return degradedPermissionCard(ev);
    }
    var permissionState = rememberPermissionState(sessionId, ev);
    var actions = permissionCardActions(permissionState ? permissionState.source : ev);
    var protocolError = Number(ev.schemaVersion || ev.schema_version || 1) >= 2 && !actions.length;
    var degradedReason = ev.degraded === true
      ? ('Policy service degraded: ' + String(ev.degradedReason || ev.degraded_reason || ev.reason || 'manual approval required'))
      : '';
    var sharedCard = sharedPrimitives.createApprovalCard({
      id: ev.permId,
      title: 'Permission Required',
      detail: ev.tool === 'run_shell' ? (ev.command || '') + ' ' + ((ev.args || []).join(' ')) : ev.tool + ': ' + (ev.command || ''),
      reason: protocolError ? 'Permission request is malformed and cannot be approved. Retry policy evaluation.' : (degradedReason || ev.reason || 'Requires approval'),
      risk: ev.degraded === true ? 'Degraded policy check' : (ev.risk || 'Memda policy'),
      scope: 'this action',
      allowAlways: false,
      actions: actions,
    }, {
      className: 'memda-perm-card',
      onResolve: function(decision) {
        var accepted = dispatchPermissionResolution(sessionId, ev, decision);
        return { ok: accepted, pending: accepted };
      },
    });
    sharedCard.id = 'memda-perm-' + ev.permId;
    var providerActions = sharedCard.querySelector('.agent-ui-approval-actions');
    if (providerActions) providerActions.classList.add('memda-perm-actions');
    if (permissionState && ['submitting', 'forwarding'].includes(permissionState.state)) {
      markPermissionCardPending(sharedCard, permissionState.selectedAction || 'allow_once');
    }
    return sharedCard;
  }

  function compactPermissionAudit(ev, copy) {
    var row = document.createElement('div');
    row.className = 'memda-perm-audit';
    row.id = 'memda-perm-' + String(ev && ev.permId || '');
    row.dataset.permId = String(ev && ev.permId || '');
    row.textContent = copy || 'Approval requested.';
    return row;
  }

  function permissionManagedInWorkBar(sessionId, permId) {
    if (!permId) return false;
    var ws = getState(sessionId);
    var active = ws && ws.workState && Array.isArray(ws.workState.active)
      ? ws.workState.active
      : [];
    return active.some(function(task) {
      var metadata = task && task.metadata || {};
      return String(task && task.status || '').toLowerCase() === 'awaiting_permission'
        && String(metadata.permId || metadata.perm_id || '') === String(permId);
    });
  }

  // Apply the resolved visual state to a permission card. `decision` is the
  // card's button decision (allow_once/allow_always/deny) or a backend decision
  // (allow/deny); `label` overrides the badge text when provided.
  function markPermissionCardResolved(card, decision, label) {
    if (!card || card.classList.contains('resolved')) return;
    card.classList.add('resolved');
    var denied = decision === 'deny' || decision === 'reject';
    if (denied) {
      card.classList.add('perm-denied');
      card.setAttribute('data-resolved', label || 'Denied');
    } else {
      card.classList.add('perm-approved');
      var allowedLabel = label || (/allow_always|always_/.test(decision) || decision === 'always'
        ? 'Allowed (always)'
        : 'Allowed (once)');
      card.setAttribute('data-resolved', allowedLabel);
    }
    var btns = card.querySelectorAll('.memda-perm-actions button');
    for (var b = 0; b < btns.length; b++) btns[b].disabled = true;
  }

  function markPermissionCardExpired(card, label) {
    if (!card || card.classList.contains('resolved')) return;
    card.classList.add('resolved', 'perm-expired');
    card.setAttribute('data-resolved', label || 'Turn no longer active');
    var btns = card.querySelectorAll('.memda-perm-actions button');
    for (var b = 0; b < btns.length; b++) btns[b].disabled = true;
  }

  // Transient state after a click, BEFORE the server's authoritative outcome. The
  // card is not yet "Allowed" — clicking an orphaned card must not look successful.
  function markPermissionCardPending(card, decision) {
    if (!card || card.classList.contains('resolved')) return;
    card.classList.add('perm-pending');
    card.setAttribute('data-pending', decision === 'deny' ? 'Denying…' : 'Submitting…');
    var btns = card.querySelectorAll('.memda-perm-actions button');
    for (var b = 0; b < btns.length; b++) btns[b].disabled = true;
  }

  function permissionAckResolvedLabel(msg) {
    if (!msg || !msg.persistRefused) return '';
    return msg.persistMessage || 'Allowed once — standing rule was not saved';
  }

  // reason-true copy. (lib/memda-permission-expiry-push.js) sends
  // one of four truthful reasons on every expiry push; the card must say
  // WHICH one, not a generic "refresh to review" that hides whether Continue
  // run would even help.
  var PERMISSION_EXPIRY_REASON_COPY = {
    run_closed: 'Run closed — Continue run to retry.',
    turn_cancelled: 'You stopped this run — Continue run to retry.',
    watchdog_quiet: 'Run closed after no activity — Continue run to retry.',
    orphan_reconciled: 'This request no longer matches the active run — Continue run to retry.',
  };

  function permissionTerminalCopy(status, reason) {
    if (status === 'expired') return PERMISSION_EXPIRY_REASON_COPY[reason] || 'Run closed — Continue run to retry.';
    if (status === 'stale') return 'Approval request changed — Continue run to retry.';
    return 'Turn no longer active — Continue run to retry.';
  }

  // ONE matcher.
  // Every terminal permission outcome — an interactive ack from
  // handlePermissionAck, expiry push (same wire shape, forwarded here
  // unchanged), the permission_resolved progress event, or a fresh
  // permission_request superseding an unresolved one for the same session —
  // funnels through here. It sweeps every surface a permission can hide
  // state in: the inline card (noteAckReceived() disarms the primitive's own
  // re-arm timer first, so it never races this authoritative outcome), the
  // WORK bar's awaiting-approval task, and the permissionStateById entry (else an
  // unbounded leak). No other call site may independently decide a
  // permission is "over" — that duplicated decision is exactly how the surfaces
  // diverged.
  function invalidatePermissionSurfaces(sessionId, permId, status, reason, extra) {
    permId = String(permId || '');
    if (!permId) return;
    extra = extra || {};
    var entry = permissionStateById.get(permId);
    var resolvedSessionId = sessionId || (entry && entry.sessionId) || '';
    var card = document.getElementById('memda-perm-' + permId);
    if (card) {
      if (typeof card.noteAckReceived === 'function') card.noteAckReceived();
      card.classList.remove('perm-pending');
      card.removeAttribute('data-pending');
      if (status === 'resolved' || status === 'denied') {
        markPermissionCardResolved(card, extra.decision || (status === 'denied' ? 'deny' : 'allow'), extra.label || '');
      } else if (status === 'expired' || status === 'stale') {
        markPermissionCardExpired(card, extra.label || permissionTerminalCopy(status, reason));
      }
    }
    if (resolvedSessionId) {
      var ws = getState(resolvedSessionId);
      if (ws && ws.workState && Array.isArray(ws.workState.active)) {
        var stillActive = ws.workState.active.filter(function(task) {
          var meta = (task && task.metadata) || {};
          return String(meta.permId || meta.perm_id || '') !== permId;
        });
        if (stillActive.length !== ws.workState.active.length) {
          ws.workState = Object.assign({}, ws.workState, { active: stillActive });
        }
      }
    }
    var terminal = status === 'resolved' || status === 'denied' || status === 'expired' || status === 'stale';
    if (terminal && resolvedSessionId) {
      permissionOutcomeOverlay().remember(getState(resolvedSessionId), entry, permId, status, reason, extra);
    }
    if (terminal) permissionStateById.delete(permId);
    else if (entry) entry.state = status;
    if (resolvedSessionId) renderWorkBar(resolvedSessionId);
  }

  // stop permissionStateById leaking without ever guessing at server
  // state. Only entries whose card is GONE FROM THE DOM are dropped, and they
  // are dropped silently (map delete only, no surface repaint): if there is no
  // card, the entry can no longer drive any UI, so it is pure garbage.
  //
  // Deliberately NOT "a fresh permission_request supersedes the older open ones"
  // (which was the proposed rule). Memda runs tool
  // calls concurrently — see stream-processor.js's `state.inFlight` /
  // `await Promise.all(state.inFlight)` — and PermissionService.pending is a
  // Map that holds several parks for one session at once, so a second ask does
  // NOT imply the first one died. Expiring it on that guess would render a
  // still-answerable permission as dead and take away the only button that
  // could resolve it — reintroducing the exact bug this change exists to
  // fix, from the opposite direction. Terminal state comes from the server:
  // an ack, or expiry push. Never from a client-side inference.
  function evictOrphanedPermissionStateForSession(sessionId, keepPermId) {
    permissionStateById.forEach(function(entry, permId) {
      if (permId === keepPermId) return;
      if (!entry || entry.sessionId !== sessionId) return;
      if (document.getElementById('memda-perm-' + permId)) return;
      permissionStateById.delete(permId);
    });
  }

  // Authoritative outcome for a permission reply, pushed by CTM after it forwards
  // to Memda (server.js handleMemdaPermissionResponse) OR by expiry push
  // (lib/memda-permission-expiry-push.js) when CTM terminalizes an open
  // permission out from under a closed run — same wire shape, same handler.
  // status:
  //   'resolved'  — a live turn accepted the reply (also covered by the
  //                 permission_resolved progress event; harmless if both arrive).
  //   'denied'    — orphaned + deny (or a denied live turn): nothing to resume.
  //   'expired'   — orphaned/run-closed and CTM could not resume; `reason` says why.
  //   'forwarding' — CTM claimed the decision and will retry delivery to Memda.
  //   'stale'      — the card identity no longer matches the server-owned intent.
  function handlePermissionAck(msg) {
    if (!msg || !msg.permId) return;
    var entry = permissionStateById.get(msg.permId) || rememberPermissionState(msg.id || '', {
      permId: msg.permId, schemaVersion: 2, approvalOptions: [], state: msg.state || msg.status || 'awaiting_user',
    });
    var status = msg.status || '';
    if (entry) {
      var nextState = msg.state || msg.status || '';
      if (nextState === 'resolved') entry.state = msg.decision === 'deny' ? 'denied' : 'resolved';
      else if (nextState === 'stale') entry.state = 'expired';
      else entry.state = nextState;
      entry.code = msg.code || '';
      entry.retryable = Boolean(msg.retryable);
      entry.stateRevision = Math.max(Number(entry.stateRevision || 0), Number(msg.stateRevision || 0));
    }
    var sessionId = msg.id || (entry && entry.sessionId) || '';
    if (status === 'denied' || status === 'resolved' || status === 'expired' || status === 'stale') {
      invalidatePermissionSurfaces(sessionId, msg.permId, status, msg.reason || '', {
        decision: status === 'denied' ? 'deny' : (msg.decision || 'allow'),
        label: status === 'resolved' ? permissionAckResolvedLabel(msg) : '',
      });
      return;
    }
    var card = document.getElementById('memda-perm-' + msg.permId);
    if (card) {
      card.classList.remove('perm-pending');
      card.removeAttribute('data-pending');
      if (status === 'forwarding') {
        card.classList.add('perm-pending');
        card.setAttribute('data-pending', 'Applying approval…');
      } else if (status === 'error') {
        if (typeof card.noteAckReceived === 'function') card.noteAckReceived();
        card.setAttribute('data-pending', 'Could not submit — retry');
        var retryButtons = card.querySelectorAll('.memda-perm-actions button');
        for (var r = 0; r < retryButtons.length; r++) retryButtons[r].disabled = false;
      }
    }
    if (sessionId) renderWorkBar(sessionId);
  }

  // Render a permission card from persisted history. WORK owns controls for a
  // live runtime approval; history keeps only a compact audit row. A pending
  // row without a live run is terminalized locally instead of presenting dead
  // controls. Resolved/expired rows remain non-actionable.
  function renderPermissionCardForHistory(sessionId, permission) {
    if (permission) {
      if (permission.status === 'resolved') {
        var resolvedDecision = String(permission.decision || '').toLowerCase();
        return compactPermissionAudit(permission, /^(deny|denied|reject|rejected)$/.test(resolvedDecision)
          ? 'Approval denied.' : 'Approval completed.');
      }
      if (permission.status === 'expired') {
        return compactPermissionAudit(permission, 'Approval expired — the run is no longer active.');
      }
      if (permission.status === 'pending') {
        if (permissionManagedInWorkBar(sessionId, permission.permId)) {
          return null;
        }
        var current = getState(sessionId);
        if (!current || !current.isGenerating) {
          return compactPermissionAudit(permission, 'Approval expired — the run is no longer active.');
        }
      }
    }
    var card = renderPermissionCard(sessionId, permission);
    return card;
  }

  // ---------- sendMessage ----------
  function resolveContextSessionId(id) {
    var preferred = state.lastActiveWorkSessionId || state._savedActiveSession || '';
    if (preferred && preferred !== id) {
      var preferredSession = state.sessions.get(preferred);
      if (preferredSession && preferredSession.meta?.type !== 'memda') return preferred;
    }
    var idx = state.tabOrder.indexOf(id);
    var order = idx >= 0
      ? state.tabOrder.slice(0, idx).reverse().concat(state.tabOrder.slice(idx + 1).reverse())
      : state.tabOrder.slice().reverse();
    for (var i = 0; i < order.length; i++) {
      var sid = order[i];
      if (sid === id) continue;
      var s = state.sessions.get(sid);
      if (s && s.meta?.type !== 'memda') return sid;
    }
    return '';
  }

  // Single id-keyed insert point for a live user message. A user message reaches the
  // client from several uncoordinated sources (optimistic append, the server memda-user
  // echo, the queue pending bubble, durable transcript replay); without a shared
  // identity the UI can render one logical message as two bubbles. Keyed by a stable
  // uuid, a repeat of the same id (a double echo, a reconnect replay) is a NO-OP rather
  // than a second bubble. Returns { message, added, index }; never renders (DOM-free) so
  // it is unit-testable. An id-less (legacy) message always appends — there is no
  // identity to collapse on, and the content/timestamp fallback handles those.
  function upsertUserMessageById(ws, fields) {
    fields = fields || {};
    var uuid = fields.uuid || '';
    if (uuid && ws && Array.isArray(ws.messages)) {
      for (var i = 0; i < ws.messages.length; i++) {
        var existing = ws.messages[i];
        if (existing && existing.uuid && existing.uuid === uuid) {
          if (existing.clientOutboxGhost === true && fields.clientOutboxGhost !== true) {
            existing.content = fields.content != null ? fields.content : existing.content;
            existing.timestamp = fields.timestamp || existing.timestamp;
            existing.attachments = Array.isArray(fields.attachments) ? fields.attachments : existing.attachments;
            delete existing.clientOutboxGhost;
          }
          // a server echo / history row landing on top of an already-present row
          // (optimistic or ghost) is the durable ack for this uuid — stamp it so
          // reconcileOutboxAgainstHistory can tell "the server confirmed this" apart
          // from "the client merely typed it".
          if (CTM_CONV_TAIL_TRUTH_CLIENT && fields.durableEcho === true) existing.durableEcho = true;
          return { message: existing, added: false, index: i };
        }
      }
    }
    var msg = {
      role: 'user',
      content: fields.content != null ? fields.content : '',
      timestamp: fields.timestamp || Date.now(),
      attachments: Array.isArray(fields.attachments) ? fields.attachments : []
    };
    if (uuid) msg.uuid = uuid;
    if (fields.durableTurnId) msg.durableTurnId = String(fields.durableTurnId);
    if (fields.clientOutboxGhost === true) msg.clientOutboxGhost = true;
    if (CTM_CONV_TAIL_TRUTH_CLIENT && fields.durableEcho === true) msg.durableEcho = true;
    // both branches are the
    // funnel's live insertion point — the ghost path via the upsert-by-uuid/tail-append,
    // the echo/optimistic path via live-append. Audit mirroring stays on the shared line
    // below (ghosts are never mirrored), so the funnel is told not to mirror here.
    if (fields.insertOrdered === true) insertOutboxGhostOrdered(ws.messages, msg);
    else applyTranscriptMutation(ws, { kind: 'live-append', message: msg, mirrorToAudit: false });
    if (fields.clientOutboxGhost !== true) mirrorMessageToAudit(ws, msg);
    ws.messageCount = ws.messages.length;
    return { message: msg, added: true, index: ws.messages.indexOf(msg) };
  }

  function rerenderMemdaMessages(id, options) {
    options = options || {};
    var ws = getState(id);
    var messagesArea = document.getElementById('memda-messages-' + id);
    if (!ws || !messagesArea) return false;
    ws._renderScroll = options.restoreScroll || captureMemdaRenderScroll(messagesArea, options);
    guardMemdaHistoryScrollDuringRender(ws);
    if (options.forceBottom) ws._forceScrollNextRender = true;
    while (messagesArea.firstChild) messagesArea.removeChild(messagesArea.firstChild);
    messagesArea.dataset.lastDate = '';
    var root = document.getElementById('memda-session-' + id);
    var textarea = root && root.querySelector ? root.querySelector('.memda-input') : null;
    renderMessagesIncrementally(id, ws, messagesArea, textarea);
    return true;
  }

  function appendUserMessageToSession(id, text, attachments, timestamp, uuid, durableEcho) {
    var ws = getState(id);
    if (!ws) return null;
    var up = upsertUserMessageById(ws, {
      uuid: uuid, content: text || '', timestamp: timestamp, attachments: attachments,
      durableEcho: durableEcho === true,
    });
    var msg = up.message;
    // This IS "where the live prompt echo/ack lands" — the optimistic
    // send and the server's durable echo (handleUser) both funnel through here. Record
    // the open turn's real identity so hasOpenUserTurn/captureLiveTurnState never have
    // to guess from array position; cleared on the isGenerating falling edge (see
    // setMemdaGenerating). Idempotent on a duplicate echo of the same uuid.
    if (ctmConvOrderAuthorityClientEnabled() && msg && msg.uuid) {
      ws._openTurnPromptUuid = String(msg.uuid);
    }
    // Already present by id (a duplicate echo / reconnect replay) — reconcile, never
    // render a second bubble.
    if (!up.added) return msg;
    if (durableEcho === true) noteUnseenLiveActivity(ws);
    else {
      ws._followLive = true;
      ws._liveUnreadCount = 0;
    }
    // A brand-new prompt is a forward continuation: un-freeze any prior delete head so
    // the next history reload advances the view to this turn (delete → new prompt).
    ws.headFrozen = false;
    recordLiveRoleDelivery(ws, 'user');

    var messagesArea = document.getElementById('memda-messages-' + id);
    if (messagesArea) {
      // Sending a new prompt is an explicit user action — always land at the bottom,
      // even if a full re-render (restartVisibleMessageRenderIfBusy) intervenes. Set
      // the force flag before the restart, which re-renders synchronously.
      ws._forceScrollNextRender = true;
      if (restartVisibleMessageRenderIfBusy(id, ws)) return msg;
      rerenderMemdaMessages(id, { forceBottom: true });
    }
    return msg;
  }

  function rerenderMemdaSessionPreservingComposer(id, focusSelector) {
    var composerSnapshot = captureComposerState(id);
    renderSession(id);
    restoreComposerState(id, composerSnapshot);
    if (focusSelector) {
      setTimeout(function() {
        var root = document.getElementById('memda-session-' + id);
        var target = root && root.querySelector(focusSelector);
        if (target && typeof target.focus === 'function') {
          target.focus();
          if (target.setSelectionRange) {
            var len = target.value ? target.value.length : 0;
            target.setSelectionRange(len, len);
          }
        }
      }, 0);
    }
  }

  function editMessage(id, messageIndex) {
    var ws = getState(id);
    if (!ws) return;
    if (ws.isGenerating) {
      if (typeof toast === 'function') toast('Stop Memda before editing history.', { type: 'warning', duration: 2500, key: 'memda-stop-memda-edit-history', rateLimitMs: 0 });
      return;
    }
    var msg = ws.messages[messageIndex];
    if (!msg || msg.role !== 'user') return;
    ws.editingMessageIndex = messageIndex;
    ws.editingMessageDraft = { messageIndex: messageIndex, value: String(msg.content || '') };
    rerenderMemdaSessionPreservingComposer(id, '.memda-edit-input');
  }

  function cancelEdit(id) {
    var ws = getState(id);
    if (!ws) return;
    ws.editingMessageIndex = -1;
    ws.editingMessageDraft = null;
    rerenderMemdaSessionPreservingComposer(id);
  }

  function submitEdit(id, messageIndex) {
    var ws = getState(id);
    if (!ws) return;
    if (ws.isGenerating) {
      if (typeof toast === 'function') toast('Stop Memda before editing history.', { type: 'warning', duration: 2500, key: 'memda-stop-memda-edit-history', rateLimitMs: 0 });
      return;
    }
    var root = document.getElementById('memda-session-' + id);
    var textarea = root && root.querySelector('.memda-edit-input');
    var text = String(textarea && textarea.value || '').trim();
    var original = ws.messages[messageIndex];
    if (!original || original.role !== 'user') return;
    var attachments = Array.isArray(original.attachments) ? cloneJsonSafe(original.attachments, []) : [];
    if (!text && !attachments.length) {
      if (typeof toast === 'function') toast('Edited prompt is empty.', { type: 'warning', duration: 2000, key: 'memda-edit-prompt-empty', rateLimitMs: 0 });
      return;
    }

    if (!original.uuid) {
      if (typeof toast === 'function') toast('This legacy prompt has no durable identity and cannot be edited.', { type: 'error', duration: 3500, key: 'memda-legacy-prompt-no-identity', rateLimitMs: 0 });
      return;
    }

    var editedMessage = cloneBranchMessage(original) || { role: 'user', content: '' };
    var editUuid = newClientMessageId();
    var effectiveTreeParent = ws._branchTree && ws._branchTree.parentOf
      ? ws._branchTree.parentOf[original.uuid]
      : null;
    var parentRaw = original.parentUuid != null
      ? original.parentUuid
      : (effectiveTreeParent && effectiveTreeParent !== BRANCH_TREE_ROOT ? effectiveTreeParent : null);
    editedMessage.content = text;
    editedMessage.timestamp = Date.now();
    editedMessage.attachments = attachments;
    if (editedMessage.id && String(original.content || '') !== text) delete editedMessage.id;
    editedMessage.uuid = editUuid;
    editedMessage.parentUuid = parentRaw;
    editedMessage.displayParentUuid = original.displayParentUuid != null
      ? original.displayParentUuid
      : parentRaw;
    editedMessage.metadata = Object.assign({}, editedMessage.metadata, {
      branchEdit: true,
      forkedFromMessageId: original.uuid,
    });
    var integrity = typeof window !== 'undefined' && window.MemdaHistoryIntegrity;
    var contextPolicy = integrity && typeof integrity.contextPolicyForEdit === 'function'
      ? integrity.contextPolicyForEdit({ parentUuid: parentRaw, freshContext: false })
      : (parentRaw ? 'inherit_parent_context' : 'inherit_session_checkpoint');
    var editContextMessages = null;
    if (contextPolicy === 'inherit_session_checkpoint') {
      var audit = Array.isArray(ws.auditMessages) ? ws.auditMessages : ws.messages;
      var originalAuditIndex = audit.findIndex(function(message) { return message && message.uuid === original.uuid; });
      var checkpoint = originalAuditIndex >= 0 ? audit.slice(0, originalAuditIndex) : [];
      editContextMessages = checkpoint.filter(function(message) {
        return message && (message.role === 'user' || message.role === 'assistant');
      }).concat([editedMessage]);
    }

    graftOptimisticSibling(ws, original, editedMessage);
    mirrorMessageToAudit(ws, editedMessage);
    rebuildHistoryIntegrity(ws);
    setHistoryView(ws, 'branch');
    ws.editingMessageIndex = -1;
    ws.editingMessageDraft = null;
    recordLiveRoleDelivery(ws, 'user');
    rerenderMemdaSessionPreservingComposer(id);
    saveMemdaBranchSnapshot(id);

    sendOutboundMessage(id, text, attachments, {
      appendUser: false,
      recordHistory: true,
      outboundText: appendAttachmentReferences(text, attachments),
      timestamp: editedMessage.timestamp,
      messageUuid: editUuid,
      branchEdit: true,
      parentUuid: parentRaw,
      contextPolicy: contextPolicy,
      branchId: 'branch-' + editUuid,
      forkedFromMessageId: original.uuid,
      contextMessages: editContextMessages
    }).catch(function(error) {
      console.warn('[memda-session] branch edit send failed:', error && error.message || error);
    });
  }

  // Graft the edited prompt into the live tree as a sibling of the original so
  // the version pager works immediately, before the append-only transcript reload.
  function graftOptimisticSibling(ws, original, editedMessage) {
    var tree = ws._branchTree;
    if (!tree || !original || !original.uuid || !tree.nodes[original.uuid]) {
      var idx = ws.messages.indexOf(original);
      if (idx < 0) idx = ws.messages.length;
      ws.messages = ws.messages.slice(0, idx).concat([editedMessage]);
      ws.messageCount = ws.messages.length;
      return;
    }
    var parent = tree.parentOf[original.uuid];
    var uuid = editedMessage.uuid;
    tree.nodes[uuid] = editedMessage;
    tree.parentOf[uuid] = parent;
    (tree.childrenOf[parent] = tree.childrenOf[parent] || []).push(uuid);
    tree.order[uuid] = (Number(tree.order[original.uuid]) || 0) + 1;
    ws.headUuid = uuid;
    ws.headFrozen = false;
    ws.messages = activePathFromHead(uuid, tree);
    ws.messageCount = ws.messages.length;
  }

  function promptPurgeBaseUrl(id, sourceMessageId) {
    return '/api/memda/conversations/' + encodeURIComponent(memdaBranchSessionId(id))
      + '/prompts/' + encodeURIComponent(sourceMessageId);
  }

  function promptPurgeReadinessText(reasons) {
    var labels = {
      hard_purge_disabled: 'Prompt deletion is disabled on this instance',
      purge_key_unavailable: 'The encrypted deletion coordinator is not configured',
      provider_rewriter_unavailable: 'This provider transcript cannot yet verify deletion',
      active_turn: 'Stop Memda before deleting this prompt',
      legacy_reversible_data: 'Historical deleted prompts must be migrated first',
      provenance_incomplete: 'Some Memda-derived data lacks exact prompt provenance',
      artifact_store_unqualified: 'A Memda-derived store cannot yet verify deletion',
      peer_purge_unqualified: 'A trusted peer cannot yet verify deletion',
      offline_replica_not_revocable: 'An offline replica cannot be cryptographically revoked',
      backup_versions_unverified: 'All backup versions cannot yet be verified absent',
      physical_sanitization_unqualified: 'Physical storage sanitization is not qualified',
      postgres_physical_deletion_unqualified: 'PostgreSQL physical deletion is not qualified',
      hard_delete_unavailable: 'Every managed copy cannot yet verify deletion'
    };
    var codes = Array.isArray(reasons) ? reasons : [];
    return codes.map(function(code) { return labels[String(code)] || String(code).replace(/_/g, ' '); }).join('; ');
  }

  function announcePromptPurgeStatus(message) {
    var announcer = document.getElementById('memda-prompt-purge-announcer');
    if (!announcer) {
      announcer = document.createElement('div');
      announcer.id = 'memda-prompt-purge-announcer';
      announcer.className = 'memda-visually-hidden';
      announcer.setAttribute('role', 'status');
      announcer.setAttribute('aria-live', 'polite');
      announcer.setAttribute('aria-atomic', 'true');
      document.body.appendChild(announcer);
    }
    announcer.textContent = String(message || '');
  }

  function promptPurgeSourceId(message) {
    return String(message && (message.uuid || message.id) || '').trim();
  }

  function promptPurgeUiState(ws, sourceMessageId) {
    if (!ws || !sourceMessageId) return null;
    if (!ws.promptPurgeUi || typeof ws.promptPurgeUi !== 'object') {
      ws.promptPurgeUi = Object.create(null);
    }
    return ws.promptPurgeUi[sourceMessageId] || null;
  }

  function setPromptPurgeUiState(ws, sourceMessageId, next) {
    if (!ws || !sourceMessageId) return null;
    if (!ws.promptPurgeUi || typeof ws.promptPurgeUi !== 'object') {
      ws.promptPurgeUi = Object.create(null);
    }
    var prior = ws.promptPurgeUi[sourceMessageId] || {};
    ws.promptPurgeUi[sourceMessageId] = Object.assign({}, prior, next);
    return ws.promptPurgeUi[sourceMessageId];
  }

  function applyPromptPurgeButtonState(button, status) {
    if (!button) return;
    status = status || {};
    var reason = promptPurgeReadinessText(status.reasons);
    var ready = status.ready === true && status.absent !== true;
    var deleting = status.deleting === true;
    button.textContent = deleting ? 'Deleting everywhere…' : 'Delete prompt';
    button.disabled = deleting || !ready;
    button.title = deleting ? 'Deleting this prompt family everywhere'
      : (ready ? 'Delete this prompt everywhere'
        : (reason || (status.absent ? 'This prompt is already absent'
          : 'Checking whether every managed copy can be deleted')));
    button.setAttribute('aria-label', ready && !deleting
      ? 'Delete prompt' : 'Delete prompt unavailable: ' + button.title);
  }

  function inspectPromptPurgeReadiness(id, message, button) {
    var ws = getState(id);
    var sourceMessageId = promptPurgeSourceId(message);
    if (!ws || !sourceMessageId) return;
    var existing = promptPurgeUiState(ws, sourceMessageId);
    if (existing && (existing.checking || existing.checked)) {
      applyPromptPurgeButtonState(button, existing);
      return;
    }
    var epoch = Number(ws.promptPurgeUiEpoch || 0);
    setPromptPurgeUiState(ws, sourceMessageId, { checking: true, checked: false });
    if (!sourceMessageId) return;
    setTimeout(function() {
      fetch(promptPurgeBaseUrl(id, sourceMessageId) + '/purge-readiness', {
        method: 'GET',
        headers: { Accept: 'application/json' }
      }).then(function(response) {
        return response.json().catch(function() { return {}; }).then(function(payload) {
          if (!response.ok) throw Object.assign(new Error(payload.code || 'hard_delete_unavailable'), payload);
          return payload;
        });
      }).then(function(readiness) {
        var current = getState(id);
        if (!current || Number(current.promptPurgeUiEpoch || 0) !== epoch) return;
        setPromptPurgeUiState(current, sourceMessageId, {
          checking: false,
          checked: true,
          ready: readiness.ready === true && readiness.absent !== true,
          absent: readiness.absent === true,
          reasons: Array.isArray(readiness.reasons) ? readiness.reasons : []
        });
      }).catch(function(error) {
        var current = getState(id);
        if (!current || Number(current.promptPurgeUiEpoch || 0) !== epoch) return;
        setPromptPurgeUiState(current, sourceMessageId, {
          checking: false,
          checked: true,
          ready: false,
          reasons: Array.isArray(error.reasons) ? error.reasons : [String(error.code || 'hard_delete_unavailable')]
        });
      }).finally(function() {
        var current = getState(id);
        if (!current || Number(current.promptPurgeUiEpoch || 0) !== epoch) return;
        var status = promptPurgeUiState(current, sourceMessageId);
        if (button && button.isConnected) applyPromptPurgeButtonState(button, status);
        else rerenderMemdaSessionPreservingComposer(id);
      });
    }, 0);
  }

  function promptPurgeImpactRows(impact) {
    var labels = {
      versions: 'Prompt versions', responses: 'Responses', laterTurns: 'Dependent messages',
      forks: 'Forked copies', attachments: 'Attachments', artifacts: 'Memda derived items',
      sessions: 'Affected sessions'
    };
    return Object.keys(labels).map(function(key) {
      return { label: labels[key], count: Math.max(0, Number(impact && impact[key]) || 0) };
    }).filter(function(row) { return row.count > 0; });
  }

  function confirmPromptPurge(impact, trigger) {
    return new Promise(function(resolve) {
      var overlay = document.createElement('div');
      overlay.className = 'memda-purge-backdrop';
      var dialog = document.createElement('div');
      dialog.className = 'memda-purge-dialog';
      dialog.setAttribute('role', 'alertdialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-labelledby', 'memda-purge-title');
      dialog.setAttribute('aria-describedby', 'memda-purge-description');
      var title = document.createElement('h2');
      title.id = 'memda-purge-title';
      title.textContent = 'Delete this prompt everywhere?';
      var description = document.createElement('p');
      description.id = 'memda-purge-description';
      description.textContent = 'This permanently deletes this prompt, all edited versions, responses, later messages that depend on it, forked copies, attachments, and Memda-derived data. This cannot be undone.';
      dialog.appendChild(title);
      dialog.appendChild(description);
      var rows = promptPurgeImpactRows(impact);
      if (rows.length) {
        var list = document.createElement('ul');
        list.className = 'memda-purge-impact';
        rows.forEach(function(row) {
          var item = document.createElement('li');
          item.textContent = row.label + ': ' + row.count;
          list.appendChild(item);
        });
        dialog.appendChild(list);
      }
      var note = document.createElement('p');
      note.className = 'memda-purge-boundary';
      note.textContent = 'Workspace files and independent provider retention are outside this deletion.';
      dialog.appendChild(note);
      var actions = document.createElement('div');
      actions.className = 'memda-purge-actions';
      var cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'memda-msg-action';
      cancel.textContent = 'Cancel';
      var confirm = document.createElement('button');
      confirm.type = 'button';
      confirm.className = 'memda-msg-action danger memda-purge-confirm';
      confirm.textContent = 'Delete prompt everywhere';
      actions.appendChild(cancel);
      actions.appendChild(confirm);
      dialog.appendChild(actions);
      overlay.appendChild(dialog);
      document.body.appendChild(overlay);
      var settled = false;
      function close(accepted) {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKeydown, true);
        overlay.remove();
        if (trigger && typeof trigger.focus === 'function') trigger.focus();
        resolve(accepted);
      }
      function onKeydown(event) {
        if (event.key === 'Escape') { event.preventDefault(); close(false); }
        if (event.key === 'Tab') {
          var focusable = [cancel, confirm];
          var currentIndex = focusable.indexOf(document.activeElement);
          var nextIndex = event.shiftKey
            ? (currentIndex <= 0 ? focusable.length - 1 : currentIndex - 1)
            : (currentIndex < 0 || currentIndex === focusable.length - 1 ? 0 : currentIndex + 1);
          event.preventDefault();
          focusable[nextIndex].focus();
        }
      }
      document.addEventListener('keydown', onKeydown, true);
      cancel.addEventListener('click', function() { close(false); });
      confirm.addEventListener('click', function() { close(true); });
      cancel.focus();
    });
  }

  function purgeResponsePayload(response) {
    if (response.status === 204) return Promise.resolve({ complete: true });
    return response.json().catch(function() { return {}; }).then(function(payload) {
      if (!response.ok) {
        var error = new Error(payload.error || payload.code || 'Delete prompt failed');
        error.code = payload.code || payload.error || '';
        error.remediation = payload.remediation || [];
        throw error;
      }
      return payload;
    });
  }

  function deleteFromPrompt(id, messageIndex, trigger) {
    var ws = getState(id);
    if (!ws) return Promise.resolve(false);
    ws.historyView = 'branch';
    if (ws.isGenerating) {
      if (typeof toast === 'function') toast('Stop Memda before deleting this prompt.', { type: 'warning', duration: 2500, key: 'memda-stop-memda-delete-prompt', rateLimitMs: 0 });
      return Promise.resolve(false);
    }
    var msg = ws.messages[messageIndex];
    var sourceMessageId = promptPurgeSourceId(msg);
    var purgeUi = promptPurgeUiState(ws, sourceMessageId);
    if (!msg || msg.role !== 'user' || (purgeUi && purgeUi.deleting)) return Promise.resolve(false);
    if (!sourceMessageId) {
      if (typeof toast === 'function') toast('This prompt has no durable source identity and cannot be deleted safely.', { type: 'error', duration: 3500, key: 'memda-prompt-no-source-identity', rateLimitMs: 0 });
      return Promise.resolve(false);
    }
    var baseUrl = promptPurgeBaseUrl(id, sourceMessageId);
    var accepted = false;
    return fetch(baseUrl + '/purge-intents', { method: 'POST', headers: { Accept: 'application/json' } })
      .then(function(response) {
        return response.json().catch(function() { return {}; }).then(function(payload) {
          if (!response.ok) {
            var unavailable = new Error(payload.error || payload.code || 'Delete prompt is unavailable');
            unavailable.code = payload.code || payload.error || '';
            unavailable.remediation = payload.remediation || [];
            throw unavailable;
          }
          payload.generationEtag = response.headers.get('ETag') || payload.generationEtag || '';
          return payload;
        });
      }).then(function(preflight) {
        if (preflight.absent) {
          handleContentGenerationChanged({ id: id, sessionId: id, reason: 'prompt-already-absent' });
          return false;
        }
        return confirmPromptPurge(preflight.impact || {}, trigger).then(function(confirmed) {
          if (!confirmed) return false;
          accepted = true;
          setPromptPurgeUiState(ws, sourceMessageId, { deleting: true, ready: false });
          announcePromptPurgeStatus('Deleting prompt family everywhere.');
          rerenderMemdaSessionPreservingComposer(id);
          var requestId = window.crypto && typeof window.crypto.randomUUID === 'function'
            ? window.crypto.randomUUID()
            : String(Date.now()) + '-' + Math.random().toString(16).slice(2);
          return fetch(baseUrl, {
            method: 'DELETE',
            headers: {
              Accept: 'application/json',
              'If-Match': preflight.generationEtag,
              'Idempotency-Key': requestId,
              'X-CTM-Purge-Intent': preflight.intentId
            }
          }).then(purgeResponsePayload).then(function(result) {
            if (result && result.status === 'deleting') {
              if (typeof toast === 'function') toast('Deleting this prompt everywhere…', { type: 'info' });
              return true;
            }
            handleContentGenerationChanged({ id: id, sessionId: id, reason: 'prompt-purged' });
            return true;
          });
        });
      }).catch(function(error) {
        var blockedReason = promptPurgeReadinessText(error.remediation || [error.code || 'hard_delete_unavailable']);
        setPromptPurgeUiState(ws, sourceMessageId, accepted
          ? { deleting: true, blocked: true, blockedReason: blockedReason, ready: false }
          : { deleting: false });
        rerenderMemdaSessionPreservingComposer(id);
        var remediation = Array.isArray(error.remediation) && error.remediation.length
          ? ' (' + error.remediation.join(', ') + ')' : '';
        if (typeof toast === 'function') toast((error.message || 'Delete prompt failed') + remediation, { type: 'error', duration: 5000, key: 'memda-delete-prompt-failed:' + id, sessionId: id });
        announcePromptPurgeStatus(accepted
          ? 'Prompt deletion paused. ' + blockedReason + '. CTM will retry automatically.'
          : 'Prompt deletion was not started. ' + blockedReason + '.');
        return false;
      });
  }

  function recordLiveRoleDelivery(ws, role) {
    if (!ws || !role) return;
    if (!ws._lastLiveRoleAt) ws._lastLiveRoleAt = {};
    ws._lastLiveRoleAt[role] = Date.now();
  }

  function recentlyDeliveredLiveRole(ws, role) {
    var at = ws && ws._lastLiveRoleAt && Number(ws._lastLiveRoleAt[role] || 0);
    return !!(at && Date.now() - at < TRANSCRIPT_LIVE_ECHO_SKIP_MS);
  }

  function memdaSessionIsActive(id) {
    if (!id || typeof state === 'undefined') return false;
    if (state.activeTab === id) return true;
    var container = document.getElementById('memda-session-' + id);
    return !!(container && container.classList && container.classList.contains('active'));
  }

  // A tail scan for a
  // trailing user row is wrong once the client tracks the open turn's real identity —
  // a STALE unanswered prompt that isn't actually the current in-flight turn (e.g. a
  // durable page that still ends on an old unanswered prompt) must not be mistaken for
  // "open" just because it happens to sit last in the array. When ws._openTurnPromptUuid
  // is set (recorded where the live prompt echo/ack lands — see appendUserMessageToSession
  // — and cleared on the isGenerating falling edge — see setMemdaGenerating), identity
  // wins: the turn is open only if that exact prompt uuid is still present in
  // ws.messages; otherwise it is NOT open, full stop (no tail-scan fallback while the
  // flag is on — see captureLiveTurnState for why a fallback here would re-graft a dead
  // prompt as open). The tail scan survives only as the fallback (flag OFF, or
  // no identity recorded yet).
  function hasOpenUserTurn(ws) {
    if (!ws) return false;
    if (ctmConvOrderAuthorityClientEnabled() && ws._openTurnPromptUuid) {
      var identityMessages = Array.isArray(ws.messages) ? ws.messages : [];
      var wantUuid = String(ws._openTurnPromptUuid);
      for (var u = 0; u < identityMessages.length; u++) {
        if (identityMessages[u] && String(identityMessages[u].uuid || '') === wantUuid) return true;
      }
      return false;
    }
    var messages = Array.isArray(ws.messages) ? ws.messages : [];
    for (var i = messages.length - 1; i >= 0; i--) {
      var role = messages[i] && messages[i].role;
      if (role === 'assistant') return false;
      if (role === 'user') return true;
    }
    return false;
  }

  function isOpenTurnActivityMessage(msg) {
    if (!msg || !msg.liveActivity) return false;
    var meta = msg.metadata || {};
    if (meta.source === 'memda-open-turn-activity') return true;
    var content = String(msg.content || msg.text || '').trim();
    return msg.role === 'system' && content.indexOf('Memda is working on this prompt.') === 0;
  }

  function latestOpenTurnActivityMessage(messages) {
    messages = Array.isArray(messages) ? messages : [];
    for (var index = messages.length - 1; index >= 0; index--) {
      if (isOpenTurnActivityMessage(messages[index])) return messages[index];
      if (messages[index] && messages[index].role === 'assistant') return null;
    }
    return null;
  }

  function hydratedTurnSegmentKey(segment) {
    return [
      String(segment && segment.kind || ''),
      String(segment && segment.toolCallId || ''),
      String(segment && segment.messageId || ''),
      String(segment && segment.sectionId || ''),
      String(segment && (segment.visibility || segment.providerVisibility) || ''),
    ].join(':');
  }

  function mergeHydratedTurnSegments(durableSegments, liveSegments) {
    var merged = cloneJsonSafe(Array.isArray(durableSegments) ? durableSegments : [], []);
    var indexes = Object.create(null);
    for (var index = 0; index < merged.length; index++) {
      indexes[hydratedTurnSegmentKey(merged[index])] = index;
    }
    (Array.isArray(liveSegments) ? liveSegments : []).forEach(function(segment) {
      var key = hydratedTurnSegmentKey(segment);
      if (!Object.prototype.hasOwnProperty.call(indexes, key)) {
        indexes[key] = merged.length;
        merged.push(cloneJsonSafe(segment, segment));
        return;
      }
      var priorIndex = indexes[key];
      var priorText = String(merged[priorIndex] && merged[priorIndex].text || '');
      var nextText = String(segment && segment.text || '');
      if (nextText.length > priorText.length) {
        merged[priorIndex] = Object.assign({}, merged[priorIndex], cloneJsonSafe(segment, segment));
      }
    });
    return merged;
  }

  function assistantHasSemanticActivity(assistant) {
    if (!assistant) return false;
    return renderableToolCalls(assistant.toolCalls || []).length > 0
      || liveSegmentsHaveText(assistant.segments || []);
  }

  function hydrateAssistantFromOpenActivity(assistant, activity) {
    if (!activity) return assistant;
    assistant = assistant || { toolCalls: [] };
    var metadata = activity.metadata && typeof activity.metadata === 'object' ? activity.metadata : {};
    var durableCalls = (Array.isArray(activity.toolCalls) ? activity.toolCalls : []).map(normalizeToolCall);
    var liveCalls = Array.isArray(assistant.toolCalls) ? assistant.toolCalls : [];
    assistant.toolCalls = dedupeActivityToolCalls(liveCalls.concat(durableCalls));
    assistant.segments = mergeHydratedTurnSegments(metadata.turnSegments, assistant.segments);
    if (!Array.isArray(assistant.providerAttempts) || !assistant.providerAttempts.length) {
      assistant.providerAttempts = cloneJsonSafe(metadata.providerAttempts || [], []);
    }

    var latestSegment = null;
    for (var index = assistant.segments.length - 1; index >= 0; index--) {
      var candidate = assistant.segments[index];
      if (!candidate) continue;
      if (candidate.kind === 'tool' || candidate.kind === 'reasoning'
          || candidate.kind === 'reasoning_state' || candidate.kind === 'narration') {
        latestSegment = candidate;
        break;
      }
    }
    if (latestSegment && latestSegment.kind === 'tool') {
      var actionTool = null;
      for (var toolIndex = assistant.toolCalls.length - 1; toolIndex >= 0; toolIndex--) {
        var candidateTool = assistant.toolCalls[toolIndex];
        if (!latestSegment.toolCallId
            || String(candidateTool && candidateTool.id || '') === String(latestSegment.toolCallId)) {
          actionTool = candidateTool;
          break;
        }
      }
      assistant.turnState = liveToolActionState(
        actionTool,
        latestSegment.timestamp || activity.timestamp || Date.now()
      );
    } else if (latestSegment && latestSegment.kind === 'reasoning') {
      assistant.turnState = null;
    } else if (assistantHasSemanticActivity(assistant)
        && assistant.turnState && assistant.turnState.state === 'waiting_for_model') {
      assistant.turnState = null;
    }
    return assistant;
  }

  function isCompletedTurnActivityMessage(msg) {
    if (!msg || !msg.liveActivity) return false;
    var meta = msg.metadata || {};
    var content = String(msg.content || msg.text || '').trim();
    return meta.completed === true
      || meta.stopped === true
      || meta.source === 'memda-live-completed-turn-activity'
      || meta.source === 'memda-live-stopped-turn-activity'
      || meta.source === 'memda-completed-turn-activity'
      || meta.source === 'memda-stopped-turn-activity'
      || content.indexOf('Memda activity log for this prompt.') === 0;
  }

  function hasCompletedTurnActivityMessage(list) {
    if (!Array.isArray(list)) return false;
    for (var i = 0; i < list.length; i++) {
      if (isCompletedTurnActivityMessage(list[i])) return true;
    }
    return false;
  }

  function captureLiveTurnState(id, ws) {
    if (!ws || !ws.isGenerating) return null;
    var messagesArea = document.getElementById('memda-messages-' + id);
    var hasLiveDom = !!(messagesArea && messagesArea.querySelector('.memda-live-activity, .memda-thinking'));
    var assistant = ws._currentAssistant || null;
    var hasAssistantActivity = !!(assistant && Array.isArray(assistant.toolCalls) && assistant.toolCalls.length);
    var messages = Array.isArray(ws.messages) ? ws.messages : [];
    // With identity tracked (ws._openTurnPromptUuid set), the open turn
    // is exactly the prompt with that uuid — never "whatever trailing user row is last".
    // hasOpenUserTurn already returns false when the flag is on and the uuid is absent
    // from ws.messages, but hasLiveDom/hasAssistantActivity can still be true (stale DOM,
    // or an assistant object left over from the PREVIOUS turn) — without this guard the
    // tail scan below would still find and re-graft that old, no-longer-open prompt.
    // So when identity is being tracked, a miss means capture NOTHING, full stop.
    var identityGated = ctmConvOrderAuthorityClientEnabled() && !!ws._openTurnPromptUuid;
    if (!hasOpenUserTurn(ws) && !hasLiveDom && !hasAssistantActivity && !identityGated) return null;
    var openMessages = [];
    if (identityGated) {
      var wantUuid = String(ws._openTurnPromptUuid);
      var openIndex = -1;
      for (var u = 0; u < messages.length; u++) {
        if (messages[u] && String(messages[u].uuid || '') === wantUuid) { openIndex = u; break; }
      }
      if (openIndex < 0) return null;
      openMessages = messages.slice(openIndex).filter(function(message) {
        return !isOpenTurnActivityMessage(message);
      });
    } else {
      if (!hasOpenUserTurn(ws) && !hasLiveDom && !hasAssistantActivity) return null;
      for (var i = messages.length - 1; i >= 0; i--) {
        if (messages[i] && messages[i].role === 'assistant') break;
        if (messages[i] && messages[i].role === 'user') {
          openMessages = messages.slice(i).filter(function(message) {
            return !isOpenTurnActivityMessage(message);
          });
          break;
        }
      }
    }
    return {
      currentAssistant: assistant,
      hadLiveDom: hasLiveDom || hasAssistantActivity,
      openMessages: openMessages
    };
  }

  function mergeCapturedOpenTurn(messages, liveTurn) {
    // + match the open turn on the plain uuid||id identity, then by the shared coverage oracle (id-first, one store row per pending row, then same text within slack).
    var out = Array.isArray(messages) ? messages.slice() : [];
    var openMessages = liveTurn && Array.isArray(liveTurn.openMessages) ? liveTurn.openMessages : [];
    if (!openMessages.length) return out;
    var known = new Set(out.map(function(row) { return row && (row.uuid || row.id) || ''; }).filter(Boolean));
    openMessages.forEach(function(row) {
      var openId = row && (row.uuid || row.id) || '';
      if ((openId && known.has(openId)) || sessionRuntimeHelpers().pendingPromptCoveredByStore(messages, row, openMessages)) return;
      out.push(row); if (openId) known.add(openId);
    });
    return out;
  }

  function ensurePendingThinking(id) {
    var ws = getState(id);
    var messagesArea = document.getElementById('memda-messages-' + id);
    if (!ws || !messagesArea || !ws.isGenerating || !hasOpenUserTurn(ws)) return;
    if (ws._currentAssistant && ws._currentAssistant.turnState) return;
    if (messagesArea.querySelector('.memda-live-activity')) return;
    if (!messagesArea.querySelector('.memda-thinking')) {
      var wasNearBottom = isNearBottom(messagesArea);
      messagesArea.appendChild(createThinking());
      scrollToBottom(messagesArea, { force: wasNearBottom });
    }
  }

  function scheduleTranscriptAttach(id, reason) {
    var ws = getState(id);
    var s = state.sessions.get(id);
    if (!ws || !s) return;
    if (ws._transcriptAttachTimer) clearTimeout(ws._transcriptAttachTimer);
    ws._transcriptAttachTimer = setTimeout(function() {
      ws._transcriptAttachTimer = null;
      var latestSession = state.sessions.get(id);
      if (!latestSession || !memdaSessionIsActive(id)) return;
      latestSession.needsAttach = false;
      requestHistory(id, reason || 'memda-transcript-append', { force: true });
    }, TRANSCRIPT_ATTACH_DEBOUNCE_MS);
  }

  var pageLocation = null;
  // The location subsystem is the shared module the Memda shell
  // created for this surface and published in ONE named place
  // (public/js/memda/shell.js `MemdaShell.location`) — never the panel
  // global `window.MD`. The shell is created only when the MEMDA panel is
  // opened, so a coding session driven without it would send a weather
  // prompt with no location at all; until a shell publishes its
  // instance, this composer uses one of its own over the same desktop
  // transport the panel uses (public/js/memda.js `_memdaTransport`).
  function locationForMessage() {
    if (typeof window === 'undefined') return null;
    var shell = window.MemdaShell || null;
    if (shell && shell.location) return shell.location;
    if (pageLocation) return pageLocation;
    if (!window.MemdaLocation || typeof window.MemdaLocation.create !== 'function') return null;
    if (!window.MemdaTransport || typeof window.MemdaTransport.desktop !== 'function') return null;
    pageLocation = window.MemdaLocation.create({ api: window.MemdaTransport.desktop({ base: '' }) });
    return pageLocation;
  }

  function maybePrepareLocationForMessage(message) {
    try {
      var location = locationForMessage();
      if (location && typeof location.prepareForMessage === 'function') {
        return Promise.resolve(location.prepareForMessage(message));
      }
    } catch (err) {
      return Promise.reject(err);
    }
    return Promise.resolve();
  }

  var WORK_ACTIVE_STATUSES = { queued: true, running: true, stopping: true, awaiting_permission: true };

  function normalizeWorkState(raw, id) {
    raw = raw && typeof raw === 'object' ? raw : {};
    var tasks = Array.isArray(raw.tasks) ? raw.tasks : [];
    var active = Array.isArray(raw.active) ? raw.active : tasks.filter(function(task) {
      return !!WORK_ACTIVE_STATUSES[String(task && task.status || '').toLowerCase()];
    });
    var recent = Array.isArray(raw.recent) ? raw.recent : tasks.filter(function(task) {
      return !WORK_ACTIVE_STATUSES[String(task && task.status || '').toLowerCase()];
    });
    var counts = raw.counts && typeof raw.counts === 'object' ? raw.counts : {};
    return {
      sessionId: raw.sessionId || raw.id || id,
      updatedAt: Number(raw.updatedAt || Date.now()),
      // the id Memda's
      // CodingRunController actually keys activeRuns/inputQueues on. Steer/interject
      // must send this, not the CTM session id, or the lookup misses every time.
      runtimeTurnId: raw.runtimeTurnId || '',
      tasks: tasks,
      active: active,
      recent: recent,
      counts: {
        running: Number(counts.running || active.length || 0),
        shells: Number(counts.shells || 0),
        agents: Number(counts.agents || 0),
        tools: Number(counts.tools || 0),
        skills: Number(counts.skills || 0),
        queued: Number(counts.queued || 0),
        stopping: Number(counts.stopping || 0),
        awaitingPermission: Number(counts.awaitingPermission || counts.awaiting_permission || 0)
      },
      isolation: raw.isolation || null,
      goal: raw.goal && typeof raw.goal === 'object' ? raw.goal : null
    };
  }

  function workStateHasSignal(work) {
    if (!work) return false;
    var counts = work.counts || {};
    return (work.active && work.active.length)
      || (work.recent && work.recent.length)
      || Number(counts.queued || 0) > 0;
  }

  function workStateHasActiveWork(work) {
    if (!work) return false;
    var tasks = [];
    if (Array.isArray(work.tasks)) tasks = tasks.concat(work.tasks);
    if (Array.isArray(work.active)) tasks = tasks.concat(work.active);
    for (var i = 0; i < tasks.length; i++) {
      if (WORK_ACTIVE_STATUSES[String(tasks[i] && tasks[i].status || '').toLowerCase()]) return true;
    }
    var counts = work.counts || {};
    return Number(counts.running || 0) > 0
      || Number(counts.queued || 0) > 0
      || Number(counts.stopping || 0) > 0
      || Number(counts.awaitingPermission || 0) > 0;
  }

  function memdaGenerationReconcileEnabled() {
    return typeof window === 'undefined' || window.CTM_MEMDA_GEN_RECONCILE !== false;
  }

  function workKindLabel(kind) {
    var key = String(kind || '').toLowerCase();
    if (key === 'shell') return 'shell';
    if (key === 'agent') return 'agent';
    if (key === 'skill') return 'skill';
    if (key === 'turn') return 'turn';
    return 'tool';
  }

  function workTaskAge(task) {
    var start = Number(task && (task.startedAt || task.started_at) || 0);
    if (!start) return '';
    var ms = Math.max(0, Date.now() - start);
    if (ms < 1000) return 'now';
    if (ms < 60000) return Math.floor(ms / 1000) + 's';
    if (ms < 3600000) return Math.floor(ms / 60000) + 'm';
    return Math.floor(ms / 3600000) + 'h';
  }

  function workChip(label, value, tone) {
    var chip = document.createElement('span');
    chip.className = 'memda-work-chip' + (tone ? ' ' + tone : '');
    chip.textContent = value ? label + ' ' + value : label;
    return chip;
  }

  function goalProjectionApi() {
    return typeof window !== 'undefined' ? window.MemdaGoalProjection : null;
  }

  function externalInteractionApi() {
    return typeof window !== 'undefined' ? window.MemdaExternalInteraction : null;
  }

  function setExternalInteractionProjection(id, interaction) {
    var ws = getState(id);
    var api = externalInteractionApi();
    var safe = api && typeof api.normalize === 'function' ? api.normalize(interaction) : null;
    if (!ws || !safe || !ws.goalProjection || ws.goalProjection.goalId !== safe.goalId) return false;
    var current = ws.goalProjection.interaction;
    if (current && Number(current.version || 0) > Number(safe.version || 0)) return false;
    ws.goalProjection = Object.assign({}, ws.goalProjection, { interaction: safe });
    renderGoalStrip(id);
    renderWorkBar(id);
    return true;
  }

  function externalInteractionClient(id) {
    var api = externalInteractionApi();
    if (!api || typeof api.createClient !== 'function') return null;
    var existing = _externalInteractionClients.get(id);
    if (existing) return existing;
    var client = api.createClient({ sessionId: id, token: (state && state.token) || '' });
    client.subscribe(function(interaction) { setExternalInteractionProjection(id, interaction); });
    _externalInteractionClients.set(id, client);
    return client;
  }

  async function interactionRevision(text) {
    var bytes = new TextEncoder().encode(String(text || ''));
    if (window.crypto && window.crypto.subtle) {
      var digest = await window.crypto.subtle.digest('SHA-256', bytes);
      return 'sha256:' + Array.from(new Uint8Array(digest)).map(function(byte) {
        return byte.toString(16).padStart(2, '0');
      }).join('');
    }
    return 'bytes:' + bytes.byteLength;
  }

  function showExternalInteractionPaste(root, submit, restoreControl) {
    var interactionApi = externalInteractionApi();
    if (interactionApi && typeof interactionApi.openPasteEditor === 'function') {
      interactionApi.openPasteEditor(root, { restoreControl: restoreControl, onSubmit: submit });
      return;
    }
    var existing = root.querySelector('.memda-external-interaction-fallback');
    if (existing) { existing.querySelector('textarea')?.focus(); return; }
    var form = document.createElement('form');
    form.className = 'memda-external-interaction-fallback';
    var label = document.createElement('label');
    label.textContent = 'Paste the requested source text';
    var input = document.createElement('textarea');
    input.required = true;
    input.maxLength = 2 * 1024 * 1024;
    input.rows = 5;
    input.autocomplete = 'off';
    label.appendChild(input);
    form.appendChild(label);
    var privacy = document.createElement('span');
    privacy.id = 'memda-external-paste-privacy-' + String(root.dataset.interactionId || 'request')
      + (root.classList.contains('is-compact') ? '-compact' : '-card');
    input.setAttribute('aria-describedby', privacy.id);
    privacy.className = 'memda-external-interaction-privacy';
    privacy.textContent = 'Sent only to this waiting goal and stored with protected input encryption.';
    form.appendChild(privacy);
    var sendButton = document.createElement('button');
    sendButton.type = 'submit';
    sendButton.textContent = 'Use pasted text';
    form.appendChild(sendButton);
    var cancelButton = document.createElement('button');
    cancelButton.type = 'button';
    cancelButton.textContent = 'Cancel';
    form.appendChild(cancelButton);
    function dismiss() {
      form.remove();
      if (restoreControl && restoreControl.isConnected) restoreControl.focus();
    }
    cancelButton.addEventListener('click', dismiss);
    form.addEventListener('keydown', function(event) {
      if (event.key === 'Escape') { event.preventDefault(); dismiss(); }
    });
    form.addEventListener('submit', function(event) {
      event.preventDefault();
      if (!input.value.trim()) return;
      submit(input.value, sendButton);
    });
    root.appendChild(form);
    input.focus();
  }

  function chooseExternalInteractionFile(root, submit, restoreControl) {
    var interactionApi = externalInteractionApi();
    if (interactionApi && typeof interactionApi.openTextFilePicker === 'function') {
      interactionApi.openTextFilePicker(root, { restoreControl: restoreControl, onFile: async function(file) {
        if (file.size > 2 * 1024 * 1024) {
          if (typeof toast === 'function') toast('Protected content must be 2 MiB or smaller. Choose a smaller file or paste less text.', {
            type: 'error', key: 'memda-external-upload-limit',
          });
          return false;
        }
        try { return await submit(await file.text(), null, file.name); }
        catch (error) {
          if (typeof toast === 'function') toast(error && error.message || 'The selected file could not be read.', {
            type: 'error', key: 'memda-external-upload-read',
          });
          return false;
        }
      } });
      return;
    }
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = '.txt,.md,.html,.htm,.csv,.json,text/plain,text/markdown,text/html,text/csv,application/json';
    input.hidden = true;
    var cleaned = false;
    function cleanup() {
      if (cleaned) return;
      cleaned = true;
      input.remove();
      if (restoreControl && restoreControl.isConnected) restoreControl.focus();
    }
    input.addEventListener('cancel', cleanup);
    input.addEventListener('change', async function() {
      var file = input.files && input.files[0];
      if (!file) { cleanup(); return; }
      if (file.size > 2 * 1024 * 1024) {
        if (typeof toast === 'function') toast('Protected content must be 2 MiB or smaller. Choose a smaller file or paste less text.', {
          type: 'error', key: 'memda-external-upload-limit',
        });
        cleanup();
        return;
      }
      try { await submit(await file.text(), null, file.name); }
      catch (error) {
        if (typeof toast === 'function') toast(error && error.message || 'The selected file could not be read.', {
          type: 'error', key: 'memda-external-upload-read',
        });
      }
      finally { cleanup(); }
    });
    root.appendChild(input);
    input.click();
  }

  async function dispatchExternalInteractionAction(id, action, button, interaction, root, content, filename) {
    var client = externalInteractionClient(id);
    if (!client) return false;
    var originalRoot = root;
    var compactTrigger = originalRoot.classList.contains('is-compact')
      ? originalRoot.querySelector('.memda-external-interaction-more > summary') : null;
    if (root.classList.contains('is-compact') && ['paste', 'upload', 'cancel'].includes(action)) {
      var fullSlot = document.getElementById('memda-goal-strip-' + id);
      var fullRoot = fullSlot && fullSlot.querySelector('.memda-external-interaction:not(.is-compact)');
      if (fullRoot) root = fullRoot;
    }
    if (action === 'cancel' && content !== '__confirmed__') {
      var interactionUi = externalInteractionApi();
      if (interactionUi && typeof interactionUi.openCancelConfirmation === 'function') {
        interactionUi.openCancelConfirmation(root, {
          restoreControl: compactTrigger || button,
          onConfirm: function(confirmButton) {
            return dispatchExternalInteractionAction(id, action, confirmButton, interaction, root,
              '__confirmed__');
          },
        });
        return true;
      }
      var existingConfirm = root.querySelector('.memda-external-interaction-confirm');
      if (existingConfirm) { existingConfirm.querySelector('button')?.focus(); return true; }
      var confirm = document.createElement('div');
      confirm.className = 'memda-external-interaction-confirm';
      confirm.setAttribute('role', 'group');
      var confirmId = 'memda-interaction-cancel-' + String(interaction.interactionId).replace(/[^a-zA-Z0-9_-]/g, '-');
      confirm.setAttribute('aria-labelledby', confirmId);
      var message = document.createElement('strong');
      message.id = confirmId;
      message.textContent = 'Cancel this run? This stops the waiting goal.';
      confirm.appendChild(message);
      var confirmCancel = document.createElement('button');
      confirmCancel.type = 'button';
      confirmCancel.className = 'memda-external-interaction-action danger';
      confirmCancel.textContent = 'Yes, cancel run';
      var keep = document.createElement('button');
      keep.type = 'button';
      keep.className = 'memda-external-interaction-action';
      keep.textContent = 'Keep waiting';
      var restoreControl = compactTrigger || button;
      function closeConfirm() {
        confirm.remove();
        if (restoreControl && restoreControl.isConnected) restoreControl.focus();
      }
      keep.addEventListener('click', closeConfirm);
      confirm.addEventListener('keydown', function(event) { if (event.key === 'Escape') { event.preventDefault(); closeConfirm(); } });
      confirmCancel.addEventListener('click', async function() {
        confirm.setAttribute('aria-busy', 'true');
        confirmCancel.disabled = true;
        keep.disabled = true;
        confirmCancel.textContent = 'Cancelling…';
        var succeeded = await dispatchExternalInteractionAction(id, action, confirmCancel, interaction, root,
          '__confirmed__', '', confirm);
        if (!succeeded && confirm.isConnected) {
          confirm.setAttribute('aria-busy', 'false');
          confirmCancel.disabled = false;
          keep.disabled = false;
          confirmCancel.textContent = 'Yes, cancel run';
          confirmCancel.focus();
        }
      });
      confirm.appendChild(confirmCancel);
      confirm.appendChild(keep);
      root.appendChild(confirm);
      confirmCancel.focus();
      return true;
    }
    if (action === 'cancel' && content === '__confirmed__') content = null;
    if (action === 'paste' && content == null) {
      showExternalInteractionPaste(root, function(text, submitButton) {
        return dispatchExternalInteractionAction(id, action, submitButton, interaction, root, text);
      }, compactTrigger || button);
      return true;
    }
    if (action === 'upload' && content == null) {
      chooseExternalInteractionFile(root, function(text, submitButton, name) {
        return dispatchExternalInteractionAction(id, action, submitButton || button, interaction, root, text, name);
      }, compactTrigger || button);
      return true;
    }
    var buttons = Array.from(root.querySelectorAll('.memda-external-interaction-action'));
    var compactSurface = root.classList.contains('is-compact');
    root.setAttribute('aria-busy', 'true');
    buttons.forEach(function(item) { item.disabled = true; });
    if (button) button.textContent = 'Working…';
    try {
      var payload = {};
      if (content != null) payload = { text: String(content), metadata: {
        revision: await interactionRevision(content), filename: String(filename || '').slice(0, 180),
      } };
      var result = await client.action(interaction, action, payload);
      if (result && result.interaction) setExternalInteractionProjection(id, result.interaction);
      if (result && result.conflict && typeof toast === 'function') toast(result.message, {
        type: 'info', key: 'memda-external-interaction-conflict:' + interaction.interactionId, sessionId: id,
      });
      var updatedSlot = document.getElementById((compactSurface ? 'memda-inline-workbar-' : 'memda-goal-strip-') + id)
        || (compactSurface ? document.getElementById('memda-workbar-' + id) : null);
      var updatedCard = updatedSlot && updatedSlot.querySelector('.memda-external-interaction');
      var nextAction = updatedCard && updatedCard.querySelector('.memda-external-interaction-action.primary, .memda-external-interaction-action');
      (nextAction || updatedCard)?.focus?.();
      return true;
    } catch (error) {
      if (typeof toast === 'function') toast(error && error.message || 'This browser action could not be completed.', {
        type: 'error', key: 'memda-external-interaction-action:' + interaction.interactionId + ':' + action,
        sessionId: id,
      });
      root.setAttribute('aria-busy', 'false');
      buttons.forEach(function(item) { item.disabled = false; });
      if (button) button.focus();
      return false;
    }
  }

  function goalVerificationLabel(verification) {
    var status = String(verification && verification.status || 'not_run').toLowerCase();
    if (status === 'passed') return 'Verification · Passed';
    if (status === 'failed') return 'Verification · Failed';
    return 'Verification · Not run';
  }

  async function dispatchDurableGoalAction(id, goal, action, button) {
    if (!goal || !goal.goalId || !action) return false;
    if (button) button.disabled = true;
    try {
      var response = await fetch('/api/memda/coding/goals/' + encodeURIComponent(goal.goalId) + '/' + action, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + ((state && state.token) || '')
        },
        body: JSON.stringify({
          ctmSessionId: id,
          expectedVersion: Number(goal.version || 0),
          idempotencyKey: 'ui-' + action + ':' + goal.goalId + ':v' + Number(goal.version || 0)
        })
      });
      var payload = await response.json().catch(function() { return {}; });
      if (!response.ok) throw new Error(payload.error || payload.message || ('Could not ' + action + ' goal'));
      if (typeof toast === 'function') {
        toast(action === 'resume' ? 'Goal resumed' : (action === 'cancel' ? 'Goal cancelled' : 'Goal paused'), {
          type: 'info', key: 'memda-goal-action:' + id + ':' + action, sessionId: id,
        });
      }
      return true;
    } catch (error) {
      if (typeof toast === 'function') toast(error && error.message || ('Could not ' + action + ' goal'), {
        type: 'error', key: 'memda-goal-action-error:' + id + ':' + action, sessionId: id,
      });
      return false;
    } finally {
      if (button) button.disabled = false;
    }
  }

  function appendGoalFact(parent, className, text) {
    var fact = document.createElement('span');
    fact.className = className;
    fact.textContent = text;
    parent.appendChild(fact);
    return fact;
  }

  // The strip used to render a blocker code raw, underscores swapped for
  // spaces. Before the taxonomy that was always "provider unavailable", because
  // every non-retryable provider failure collapsed onto that one code. Now the code
  // distinguishes the classes, so say what each one means. Critically, only
  // provider_unavailable may suggest that waiting helps: the others never clear on
  // their own, and telling a user to wait for a provider that was never down is the
  // exact defect this chain removes.
  var GOAL_BLOCKER_LABELS = {
    provider_unavailable: 'Provider unavailable — will retry',
    request_rejected: 'Provider rejected the request',
    provider_config: 'Provider needs configuration',
    provider_quota: 'Provider quota or billing',
    model_unavailable: 'Model unavailable',
    provider_error_unclassified: 'Provider failure (unclassified)'
  };

  function goalBlockerLabel(code) {
    var key = String(code || '');
    if (!key) return '';
    return GOAL_BLOCKER_LABELS[key] || key.replace(/_/g, ' ');
  }

  function renderGoalStrip(id, providedSlot) {
    var ws = getState(id);
    var slot = providedSlot || document.getElementById('memda-goal-strip-' + id);
    if (!ws || !slot) return null;
    while (slot.firstChild) slot.removeChild(slot.firstChild);
    var goal = ws.goalProjection;
    var api = goalProjectionApi();
    var interactionApi = externalInteractionApi();
    var presentation = api && typeof api.presentation === 'function' ? api.presentation(goal) : null;
    if (!goal || !presentation) {
      slot.hidden = true;
      delete slot.dataset.goalVersion;
      delete slot.dataset.goalStatus;
      return null;
    }
    // A finished goal is history, not status. Once it is completed or cancelled
    // nothing is running and there is nothing to act on, so the strip stops
    // occupying the top of the transcript — the objective is in the conversation
    // and the outcome is on the turn itself.
    var goalStatusText = String(goal.status || '').toLowerCase();
    if (goalStatusText === 'completed' || goalStatusText === 'cancelled') {
      slot.hidden = true;
      slot.dataset.goalStatus = goalStatusText;
      return null;
    }
    slot.hidden = false;
    slot.dataset.goalId = goal.goalId;
    slot.dataset.goalVersion = String(goal.version);
    slot.dataset.goalStatus = String(goal.status || '');

    // Collapsed by default: the strip sat above every transcript at full height,
    // repeating the objective the user had just typed. One line is enough to say
    // what is being pursued and how it is going; the detail is one click away and
    // the open/closed choice is remembered for this session.
    var root = document.createElement('section');
    root.className = 'memda-goal-strip tone-' + presentation.tone;
    root.setAttribute('aria-label', 'Durable coding goal');
    var goalOpen = ws._goalStripOpen === true;

    var header = document.createElement('div');
    header.className = 'memda-goal-header';
    appendGoalFact(header, 'memda-goal-kicker', 'GOAL');
    appendGoalFact(header, 'memda-goal-status', presentation.label);
    appendGoalFact(header, 'memda-goal-objective-inline', goal.objective || 'Coding goal');
    header.setAttribute('role', 'button');
    header.setAttribute('tabindex', '0');
    header.setAttribute('aria-expanded', goalOpen ? 'true' : 'false');
    root.appendChild(header);

    // The grid lives on this body, NOT on the <details>: a closed <details> with
    // display:grid does not hide its children, so the sections overlapped the
    // summary instead of collapsing (measured live: a 650px blocker inside a 36px
    // strip).
    var body = document.createElement('div');
    body.className = 'memda-goal-body';
    body.hidden = !goalOpen;
    root.appendChild(body);
    function toggleGoalBody() {
      goalOpen = !goalOpen;
      ws._goalStripOpen = goalOpen;
      body.hidden = !goalOpen;
      header.setAttribute('aria-expanded', goalOpen ? 'true' : 'false');
      root.classList.toggle('is-open', goalOpen);
    }
    header.onclick = toggleGoalBody;
    header.onkeydown = function(ev) {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggleGoalBody(); }
    };
    root.classList.toggle('is-open', goalOpen);

    var facts = document.createElement('div');
    facts.className = 'memda-goal-facts';
    var requirements = goal.requirements || {};
    appendGoalFact(facts, 'memda-goal-requirements', 'Requirements · ' + Number(requirements.satisfied || 0) + ' of ' + Number(requirements.total || 0));
    var attempt = goal.attempt || {};
    appendGoalFact(facts, 'memda-goal-attempt', 'Attempt ' + Number(attempt.number || 0) + (Number(attempt.count || 0) ? ' of ' + Number(attempt.count) : ''));
    appendGoalFact(facts, 'memda-goal-verification', goalVerificationLabel(goal.verification));
    body.appendChild(facts);

    var failed = Array.isArray(requirements.failed) ? requirements.failed : [];
    var blocker = goal.blocker || null;
    // Only say "Blocked" when the goal actually is. An unsatisfied requirement is
    // not a blocker: a model-completed read-only goal legitimately leaves its
    // artifact requirement unmet, and this line was rendering "Blocked · <the
    // objective>" underneath a header that said Completed.
    if (presentation.tone === 'blocked' || goalStatusText === 'blocked') {
      var blockerLine = document.createElement('div');
      blockerLine.className = 'memda-goal-blocker';
      var failedText = failed.length ? failed[0].text || failed[0].requirementId : '';
      // when a retry is genuinely armed, say so. A blocked strip otherwise looks
      // the same whether it will recover on its own or is waiting on the user forever.
      var redrive = goal.redrive || null;
      var retryText = '';
      if (redrive && redrive.nextAtMs) {
        var waitMs = redrive.nextAtMs - Date.now();
        retryText = waitMs > 0
          ? ' · retrying in ' + Math.max(1, Math.round(waitMs / 60000)) + 'm'
          : ' · retrying on next activity';
      }
      blockerLine.textContent = 'Blocked' + (blocker && blocker.code ? ' · ' + goalBlockerLabel(blocker.code) : '')
        + (failedText ? ' · ' + failedText : '') + retryText;
      body.appendChild(blockerLine);
    }

    var attempts = Array.isArray(goal.attempts) ? goal.attempts : [];
    if (attempts.length) {
      var history = document.createElement('details');
      history.className = 'memda-goal-attempts';
      var summary = document.createElement('summary');
      summary.textContent = 'Attempts · ' + attempts.length;
      history.appendChild(summary);
      attempts.forEach(function(item) {
        appendGoalFact(history, 'memda-goal-attempt-row', 'Attempt ' + item.number + ' · ' + String(item.status || 'unknown').replace(/_/g, ' '));
      });
      body.appendChild(history);
    }

    var actions = document.createElement('div');
    actions.className = 'memda-goal-actions';
    if (presentation.primaryAction === 'resume') {
      var resume = document.createElement('button');
      resume.type = 'button';
      resume.className = 'memda-goal-primary-action';
      resume.textContent = 'Resume';
      resume.onclick = function() { dispatchDurableGoalAction(id, goal, 'resume', resume); };
      actions.appendChild(resume);
    } else if (String(goal.status || '').toLowerCase() === 'active') {
      var manage = document.createElement('button');
      manage.type = 'button';
      manage.className = 'memda-goal-primary-action';
      manage.textContent = 'Manage';
      manage.onclick = function() {
        var latest = getState(id);
        if (!latest) return;
        latest.workDrawerOpen = true;
        renderWorkBar(id);
      };
      actions.appendChild(manage);
      var pause = document.createElement('button');
      pause.type = 'button';
      pause.className = 'memda-goal-secondary-action';
      pause.textContent = 'Stop';
      pause.onclick = function() { dispatchDurableGoalAction(id, goal, 'pause', pause); };
      actions.appendChild(pause);
    }
    if (presentation.primaryAction === 'resume') {
      var cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'memda-goal-secondary-action';
      cancel.textContent = 'Cancel goal';
      cancel.onclick = function() { dispatchDurableGoalAction(id, goal, 'cancel', cancel); };
      actions.appendChild(cancel);
    }
    if (actions.children.length) body.appendChild(actions);
    var interaction = goal.interaction;
    if (interaction && interactionApi && typeof interactionApi.render === 'function') {
      externalInteractionClient(id);
      var interactionCard = interactionApi.render(interaction, {
        compact: false,
        onAction: function(action, button, value, card) {
          dispatchExternalInteractionAction(id, action, button, value, card);
        },
      });
      if (interactionCard) root.appendChild(interactionCard);
    }
    slot.appendChild(root);
    return root;
  }

  // every non-input send() call site must check the return value.
  // `send()` (index.html) returns false and drops the frame silently when the
  // socket isn't OPEN; every Stop-button call site used to ignore that,
  // leaving the button armed with no visible outcome. This is the one
  // dispatcher every Stop affordance goes through so that check happens once.
  function dispatchMemdaCancel(id) {
    if (send({ type: 'memda-cancel', id: id })) return true;
    if (typeof toast === 'function') {
      toast('Could not send Stop — connection is down. Reconnecting…', {
        type: 'error', key: 'memda-cancel-transport:' + id, sessionId: id,
      });
    }
    return false;
  }

  function createWorkTaskRow(id, task) {
    task = task || {};
    var row = document.createElement('div');
    row.className = 'memda-work-row ' + String(task.status || 'running').toLowerCase();

    var dot = document.createElement('span');
    dot.className = 'memda-work-dot';
    row.appendChild(dot);

    var body = document.createElement('span');
    body.className = 'memda-work-row-body';
    var title = document.createElement('span');
    title.className = 'memda-work-row-title';
    title.textContent = task.label || task.summary || task.toolName || workKindLabel(task.kind);
    body.appendChild(title);
    var meta = document.createElement('span');
    meta.className = 'memda-work-row-meta';
    meta.textContent = [
      workKindLabel(task.kind),
      task.status || 'running',
      task.workerScope || task.worker_scope || '',
      workTaskAge(task)
    ].filter(Boolean).join(' · ');
    body.appendChild(meta);
    if (task.inputPreview || task.input_preview || task.summary) {
      var preview = document.createElement('span');
      preview.className = 'memda-work-row-preview';
      preview.textContent = task.inputPreview || task.input_preview || task.summary || '';
      body.appendChild(preview);
    }
    row.appendChild(body);

    var actions = document.createElement('span');
    actions.className = 'memda-work-row-actions';
    var view = document.createElement('button');
    view.type = 'button';
    view.textContent = 'View';
    view.onclick = function() {
      var area = document.getElementById('memda-messages-' + id);
      var live = area && area.querySelector('.memda-live-activity, .memda-tool-group, .memda-thinking');
      (live || area)?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      if (live && live.classList) live.classList.add('memda-work-focus');
      setTimeout(function() { if (live && live.classList) live.classList.remove('memda-work-focus'); }, 1200);
    };
    actions.appendChild(view);
    if (task.kind === 'turn' && WORK_ACTIVE_STATUSES[String(task.status || '').toLowerCase()]) {
      var stop = document.createElement('button');
      stop.type = 'button';
      stop.className = 'danger';
      stop.textContent = 'Stop';
      stop.onclick = function() { dispatchMemdaCancel(id); };
      actions.appendChild(stop);
    }
    row.appendChild(actions);
    return row;
  }

  function renderWorkDrawer(id, root, work) {
    var drawer = document.createElement('div');
    drawer.className = 'memda-work-drawer';
    var headline = document.createElement('div');
    headline.className = 'memda-work-drawer-head';
    var title = document.createElement('strong');
    title.textContent = 'Runtime work';
    headline.appendChild(title);
    var note = document.createElement('span');
    note.textContent = 'metadata only · output stays in worker/runtime logs';
    headline.appendChild(note);
    drawer.appendChild(headline);

    var ws = getState(id);
    var drawerLiveness = workDrawerLivenessLine({
      isGenerating: !!(ws && ws.isGenerating),
      streamStale: !!(ws && ws._streamStale),
      turnStartedAt: ws && ws._turnStartedAt,
      executionPhase: ws && ws._executionPhase,
      activeElapsedMs: ws && ws._executionClock
        && (ws._executionClock.activeElapsedMs || ws._executionClock.active_elapsed_ms),
      lastActivityAt: ws && ws._lastActivityAt,
      lastActivityLabel: ws && ws._lastActivityLabel,
    }, Date.now());
    if (drawerLiveness) {
      var drawerLivenessEl = document.createElement('div');
      drawerLivenessEl.className = 'memda-work-drawer-liveness';
      drawerLivenessEl.setAttribute('role', 'status');
      drawerLivenessEl.setAttribute('aria-live', 'polite');
      drawerLivenessEl.textContent = drawerLiveness;
      drawer.appendChild(drawerLivenessEl);
    }

    var active = (work.active || []).slice(0, 16);
    var recent = (work.recent || []).slice(0, 8);
    var groups = [
      { label: 'Active', rows: active },
      { label: 'Recent', rows: recent }
    ];
    groups.forEach(function(group) {
      if (!group.rows.length) return;
      var groupEl = document.createElement('div');
      groupEl.className = 'memda-work-group';
      var groupTitle = document.createElement('div');
      groupTitle.className = 'memda-work-group-title';
      groupTitle.textContent = group.label;
      groupEl.appendChild(groupTitle);
      group.rows.forEach(function(task) { groupEl.appendChild(createWorkTaskRow(id, task)); });
      drawer.appendChild(groupEl);
    });
    if (!active.length && !recent.length) {
      var empty = document.createElement('div');
      empty.className = 'memda-work-empty';
      empty.textContent = 'No runtime work is active for this session.';
      drawer.appendChild(empty);
    }
    root.appendChild(drawer);
  }

  // ---------- liveness tracking ----------
  // "Running" must be falsifiable in the UI: while a
  // turn is generating, the WORK bar shows elapsed-since-start + time-since-
  // last-activity, ticked every second by an interval created the moment
  // generation starts and cleared the moment it ends. Every isGenerating
  // flip in this file goes through setMemdaGenerating() below so the ticker
  // (and turn-start/retry bookkeeping) can never leak across sessions or
  // rerenders — the interval clears itself off its OWN captured id the
  // first tick after the session's ws object is gone, so a closed tab can't
  // leave it spinning even if nothing else got a chance to clear it.

  function formatElapsedClock(ms) {
    var totalSeconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    var minutes = Math.floor(totalSeconds / 60);
    var seconds = totalSeconds % 60;
    return minutes > 0 ? (minutes + 'm ' + seconds + 's') : (seconds + 's');
  }

  function formatAgoClock(ms) {
    var totalSeconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    if (totalSeconds < 60) return totalSeconds + 's';
    var minutes = Math.floor(totalSeconds / 60);
    if (minutes < 60) return minutes + 'm';
    return Math.floor(minutes / 60) + 'h';
  }

  // Pure — the WORK card's live status line while a turn is generating
  // (mockup: "Working · 3m 12s · last activity 8s ago
  // (read_file api-prompts.js)"). Returns null when there's nothing to show.
  function workLivenessLine(liveness, now) {
    if (!liveness || !liveness.turnStartedAt) return null;
    var executionPhase = String(liveness.executionPhase || liveness.execution_phase || '').toLowerCase();
    if (executionPhase === 'awaiting_permission' || executionPhase === 'draining_to_park') {
      return 'Awaiting your approval · execution paused at '
        + formatElapsedClock(Math.max(0, Number(liveness.activeElapsedMs || liveness.active_elapsed_ms || 0)));
    }
    now = Number(now) || Date.now();
    var line = 'Working · ' + formatElapsedClock(Math.max(0, now - Number(liveness.turnStartedAt)));
    var lastActivityAt = Number(liveness.lastActivityAt) || 0;
    if (lastActivityAt) {
      line += ' · last activity ' + formatAgoClock(Math.max(0, now - lastActivityAt)) + ' ago';
      if (liveness.lastActivityLabel) line += ' (' + liveness.lastActivityLabel + ')';
    }
    return line;
  }

  function workDrawerLivenessLine(liveness, now) {
    if (!liveness || liveness.isGenerating !== true) return null;
    if (liveness.streamStale === true) return 'Live updates delayed · resyncing';
    var line = workLivenessLine(liveness, now);
    return line ? line.replace(/^Working\b/, 'Still running') : null;
  }

  function formatClockTime(ms) {
    var d = new Date(Number(ms) || 0);
    function pad2(n) { return n < 10 ? '0' + n : String(n); }
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  // a silent running turn — zero new CONTENT parts, never a
  // transport `provider heartbeat` (stream_ping) — must say so. Pure — no
  // DOM. lastContentPartAt is ws._lastContentPartAt (noteMemdaContentPart()).
  function noOutputHeartbeatLine(liveness, now) {
    if (!liveness || !liveness.isGenerating || !liveness.turnStartedAt) return null;
    now = Number(now) || Date.now();
    var turnStartedAt = Number(liveness.turnStartedAt);
    var lastContentPartAt = Number(liveness.lastContentPartAt) || turnStartedAt;
    var silentMs = now - lastContentPartAt;
    if (silentMs < MEMDA_NO_OUTPUT_HEARTBEAT_MS) return null;
    var silentSeconds = Math.floor(Math.max(0, silentMs) / 1000);
    return 'Working — no output for ' + silentSeconds + 's (started ' + formatClockTime(turnStartedAt) + ')';
  }

  // Stamped only where a real content part is applied — never by a
  // transport `provider heartbeat` or a bare noteMemdaActivity tick.
  function noteMemdaContentPart(ws) {
    if (!ws) return;
    ws._lastContentPartAt = Date.now();
  }

  // Pure — whether/what to show for the amber "reconnecting" live state
  // (mockup: "Retrying Anthropic · attempt 2/4"). The exact
  // human copy ("Reconnecting… n/max (provider …)") is already composed
  // server-side (coding-orchestrator.js emitRetryStatus) and passed straight
  // through as retryState.message; this only decides the fallback when a
  // caller didn't send one, and never claims a turn is retrying once it's
  // null'd out (see noteMemdaActivity / setMemdaGenerating).
  function retryLivenessLine(retryState, now) {
    if (!retryState) return null;
    var line = retryState.message
      ? String(retryState.message)
      : (retryState.attempt && retryState.stepMax)
      ? ('Reconnecting… ' + retryState.attempt + '/' + retryState.stepMax)
      : 'Reconnecting…';
    var details = [];
    now = Number(now) || Date.now();
    if (Number(retryState.at) > 0) {
      details.push('waiting ' + formatElapsedClock(Math.max(0, now - Number(retryState.at))));
    }
    if (Number(retryState.deadlineMs) > 0) {
      details.push('deadline ' + formatElapsedClock(Number(retryState.deadlineMs)));
    }
    if (Number(retryState.runMax) > 0) {
      details.push('run retry ' + Math.max(0, Number(retryState.runRetries) || 0) + '/' + Number(retryState.runMax));
    }
    if (Number(retryState.nextAttemptAt) > now) {
      details.push('retry in ' + formatElapsedClock(Number(retryState.nextAttemptAt) - now));
    }
    return details.length ? line + ' · ' + details.join(' · ') : line;
  }

  function recordUnknownProgressEvent(ws, ev) {
    if (!ws || !ev || !ev.type) return null;
    var diagnostic = {
      type: String(ev.type),
      timestamp: ev.timestamp || Date.now()
    };
    if (!Array.isArray(ws._unknownProgressEvents)) ws._unknownProgressEvents = [];
    ws._unknownProgressEvents.push(diagnostic);
    if (ws._unknownProgressEvents.length > 20) {
      ws._unknownProgressEvents.splice(0, ws._unknownProgressEvents.length - 20);
    }
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('[memda-session] unknown progress event:', diagnostic.type, ev);
    }
    return diagnostic;
  }

  function memdaClientLivenessEnabled() {
    return !(window && window.CTM_MEMDA_CLIENT_LIVENESS === false);
  }

  function streamLivenessDecision(options) {
    options = options || {};
    var executionPhase = String(options.executionPhase || options.execution_phase || '').toLowerCase();
    if (options.parked === true || executionPhase === 'awaiting_permission' || executionPhase === 'draining_to_park') {
      return { stale: false, shouldPoll: false, nextPollAt: Number(options.nextPollAt || 0) };
    }
    var generating = options.generating === true;
    var now = Number(options.now) || Date.now();
    var lastAppliedEventAt = Number(options.lastAppliedEventAt) || now;
    var stale = generating && now - lastAppliedEventAt > MEMDA_STREAM_STALE_MS;
    if (!stale) return { stale: false, shouldPoll: false, nextPollAt: 0 };
    var nextPollAt = Number(options.nextPollAt) || 0;
    if (nextPollAt > now) return { stale: true, shouldPoll: false, nextPollAt: nextPollAt };
    var random = Number.isFinite(Number(options.random)) ? Number(options.random) : Math.random();
    var jitter = 0.85 + Math.max(0, Math.min(1, random)) * 0.30;
    return {
      stale: true,
      shouldPoll: true,
      nextPollAt: now + Math.round(MEMDA_STALE_REPOLL_MS * jitter),
    };
  }

  function noteMemdaAppliedEvent(ws, label) {
    if (!ws) return;
    ws._lastAppliedEventAt = Date.now();
    ws._streamStale = false;
    ws._nextStalePollAt = 0;
    if (label) ws._lastAppliedEventLabel = label;
  }

  function stopMemdaLivenessTicker(ws) {
    if (ws && ws._livenessTimer) {
      clearInterval(ws._livenessTimer);
      ws._livenessTimer = null;
    }
  }

  // no new timer — the existing 1s liveness tick recomputes the catch-up strip's
  // escalation on every beat, using elapsed wall-clock time OR a run of frames whose lag
  // never shrinks, whichever comes first. Never escalates while a turn is generating.
  // Returns true when `stalled` flipped, so the caller knows to re-render the strip.
  function updateHistoryCatchUpStallState(ws, now) {
    var catchUp = ws && ws.historyLifecycle && ws.historyLifecycle.catchUp;
    if (!catchUp || !catchUp.active) return false;
    var stalled = ws.isGenerating !== true && (
      (now - Number(catchUp.sinceMs || now)) >= MEMDA_CATCHUP_STALL_MS
      || Number(catchUp.nonShrinkingFrames || 0) >= MEMDA_CATCHUP_STALL_FRAMES
    );
    if (stalled === (catchUp.stalled === true)) return false;
    catchUp.stalled = stalled;
    return true;
  }

  function startMemdaLivenessTicker(id, ws) {
    if (!ws || ws._livenessTimer) return;
    var timer = setInterval(function() {
      var latest = getState(id);
      var catchUpLive = !!(latest && latest.historyLifecycle
        && latest.historyLifecycle.catchUp && latest.historyLifecycle.catchUp.active);
      if (!latest || (!latest.isGenerating && !catchUpLive)) {
        if (latest) {
          latest._streamStale = false;
          latest._nextStalePollAt = 0;
          renderWorkBar(id);
        }
        clearInterval(timer);
        if (latest) latest._livenessTimer = null;
        return;
      }
      if (latest.isGenerating && memdaClientLivenessEnabled()) {
        var decision = streamLivenessDecision({
          generating: true,
          executionPhase: latest._executionPhase,
          parked: latest._executionPhase === 'awaiting_permission' || latest._executionPhase === 'draining_to_park',
          lastAppliedEventAt: latest._lastAppliedEventAt || latest._turnStartedAt,
          nextPollAt: latest._nextStalePollAt,
          now: Date.now(),
        });
        latest._streamStale = decision.stale;
        latest._nextStalePollAt = decision.nextPollAt;
        if (decision.shouldPoll) {
          requestHistory(id, 'stream-stale', { force: true });
        }
      }
      if (updateHistoryCatchUpStallState(latest, Date.now())) refreshHistoryPresentation(id);
      renderWorkBar(id);
    }, 1000);
    ws._livenessTimer = timer;
  }

  // Single seam every isGenerating flip goes through:
  // starts/stops the liveness ticker, stamps turn-start on the rising edge,
  // and clears any stale retry state on either edge so a card never keeps
  // reading "retrying" once the turn has actually ended or resumed working.
  function setMemdaGenerating(id, ws, generating) {
    if (!ws) return;
    var was = ws.isGenerating;
    ws.isGenerating = !!generating;
    if (generating && !was) {
      // A new turn supersedes any prior failure notice.
      ws._terminalFailureNotice = null;
      clearMemdaActivityAnnouncementQueue(ws);
      ws._activityAnnouncementLatestPhase = '';
      ws._turnStartedAt = Date.now();
      ws._lastActivityAt = Date.now();
      ws._lastAppliedEventAt = Date.now();
      // heartbeat clock starts at turn-open until content lands.
      ws._lastContentPartAt = ws._turnStartedAt;
      ws._streamStale = false;
      ws._viewBehindSeconds = 0;
      ws._nextStalePollAt = 0;
      ws._lastActivityLabel = '';
      ws._retryState = null;
      ws._slowProvider = null;
      startMemdaLivenessTicker(id, ws);
    } else if (!generating && was) {
      ws._streamStale = false;
      ws._nextStalePollAt = 0;
      clearComposerRunHint(id);
      renderWorkBar(id);
      stopMemdaLivenessTicker(ws);
      ws._retryState = null;
      ws._slowProvider = null;
      // This falling edge IS the turn-completion signal (every
      // turn_terminal / cancelled / handleResponse-final / generation-reconcile call
      // site above funnels through this single seam) — clear the open turn's identity
      // here so a completed prompt can never again be mistaken for "still open".
      if (ctmConvOrderAuthorityClientEnabled()) ws._openTurnPromptUuid = null;
    }
  }

  // Called on every meaningful progress event so last-activity (and the
  // sidebar's quiet-time degrade, which reads ws._lastActivityAt through
  // s.memdaState) stays truthful. Resuming activity also clears a stale
  // retry banner — Codex's will_retry rule: retrying is a live state, never
  // a transcript error, and it ends the moment real work resumes.
  function noteMemdaActivity(ws, label) {
    if (!ws) return;
    ws._lastActivityAt = Date.now();
    noteMemdaAppliedEvent(ws, label || 'progress');
    if (label) ws._lastActivityLabel = label;
    ws._retryState = null;
    ws._slowProvider = null;
  }

  // pure,
  // no-DOM signature of everything renderWorkBar's full rebuild depends on,
  // EXCLUDING the ticking clock text (elapsed/last-activity/retry-wait
  // numbers) that changes every second regardless. The 1s liveness ticker
  // calls renderWorkBar on every tick; when this signature is unchanged from
  // the last render, renderWorkBarTick below updates only the live text
  // nodes instead of tearing down and rebuilding the whole subtree — which
  // used to destroy the Allow/Deny/Stop buttons out from under an in-flight
  // mousedown→mouseup, swallowing the click.
  // feeds both the signature term below (forces the one-time
  // rebuild at the 20s boundary) and the render/tick text.
  function workBarHeartbeatLine(ws) {
    if (!ws || !ws.isGenerating) return null;
    return noOutputHeartbeatLine({
      isGenerating: ws.isGenerating,
      turnStartedAt: ws._turnStartedAt,
      lastContentPartAt: ws._lastContentPartAt,
    }, Date.now());
  }

  function workBarSignature(ws, work) {
    var awaitingTask = (work.active || []).filter(function(t) {
      return String(t && t.status || '').toLowerCase() === 'awaiting_permission';
    })[0] || null;
    var permId = awaitingTask && awaitingTask.metadata && awaitingTask.metadata.permId || '';
    var permissionState = permId ? permissionStateById.get(permId) : null;
    var stopVisible = !!(work.active && work.active.some(function(t) { return t.kind === 'turn'; }));
    return [
      ws.workDrawerOpen ? 1 : 0,
      JSON.stringify(work.counts || {}),
      (work.active || []).map(function(t) { return t && (t.id || t.taskId || ''); }).join(','),
      (work.recent || []).map(function(t) { return t && (t.id || t.taskId || ''); }).join(','),
      JSON.stringify(work.isolation || null),
      ws._retryState ? (ws._retryState.message || 'retrying') : '',
      ws._streamStale ? 1 : 0,
      Number(ws._viewBehindSeconds || 0) > 10 ? 1 : 0,
      formatUsageLine(ws.usage, false) || '',
      ws._slowProvider ? (ws._slowProvider.message || 'slow') : '',
      permId,
      permissionState ? permissionState.state : '',
      ws.isGenerating ? 1 : 0,
      stopVisible ? 1 : 0,
      workBarHeartbeatLine(ws) ? 1 : 0,
      ws.goalProjection && ws.goalProjection.interaction
        ? String(ws.goalProjection.interaction.interactionId || '') + ':v' + String(ws.goalProjection.interaction.version || 0)
        : '',
    ].join('|');
  }

  // the guarded fast path: same signature as the last full render, so
  // only textContent on already-mounted, stable nodes changes. Never removes
  // or recreates a button.
  function renderWorkBarTick(ws) {
    var cache = ws._workBarCache;
    if (!cache) return false;
    if (cache.liveLineEl) {
      var liveLine = workLivenessLine({
        turnStartedAt: ws._turnStartedAt,
        executionPhase: ws._executionPhase,
        activeElapsedMs: ws._executionClock && (ws._executionClock.activeElapsedMs || ws._executionClock.active_elapsed_ms),
        lastActivityAt: ws._lastActivityAt,
        lastActivityLabel: ws._lastActivityLabel
      }, Date.now());
      if (liveLine) cache.liveLineEl.textContent = liveLine;
    }
    if (cache.retryLineEl) {
      var retryLine = retryLivenessLine(ws._retryState, Date.now());
      if (retryLine) cache.retryLineEl.textContent = retryLine;
    }
    if (cache.staleLineEl) {
      var staleText = 'Live updates stalled — resyncing…';
      if (Number(ws._viewBehindSeconds || 0) > 10) {
        staleText += ' · view ' + Math.round(Number(ws._viewBehindSeconds)) + 's behind';
      }
      cache.staleLineEl.textContent = staleText;
    }
    if (cache.drawerLiveLineEl) {
      var drawerLine = workDrawerLivenessLine({
        isGenerating: ws.isGenerating,
        streamStale: ws._streamStale,
        turnStartedAt: ws._turnStartedAt,
        executionPhase: ws._executionPhase,
        activeElapsedMs: ws._executionClock
          && (ws._executionClock.activeElapsedMs || ws._executionClock.active_elapsed_ms),
        lastActivityAt: ws._lastActivityAt,
        lastActivityLabel: ws._lastActivityLabel,
      }, Date.now());
      if (drawerLine) cache.drawerLiveLineEl.textContent = drawerLine;
    }
    if (cache.heartbeatLineEl) {
      var heartbeatLine = workBarHeartbeatLine(ws);
      if (heartbeatLine) cache.heartbeatLineEl.textContent = heartbeatLine;
    }
    return true;
  }

  function renderWorkBar(id) {
    var ws = getState(id);
    var interactionApi = externalInteractionApi();
    var standaloneSlot = document.getElementById('memda-workbar-' + id);
    var inlineSlot = document.getElementById('memda-inline-workbar-' + id);
    var slot = inlineSlot || standaloneSlot;
    if (!ws || !slot) return;
    if (inlineSlot && standaloneSlot && inlineSlot !== standaloneSlot) {
      while (standaloneSlot.firstChild) standaloneSlot.removeChild(standaloneSlot.firstChild);
      standaloneSlot.style.display = 'none';
    }
    var work = normalizeWorkState(ws.workState, id);
    // a live turn (or an in-progress retry) must show the bar even in
    // the moment before the server's first work-state push lands, so the
    // liveness/retry line below is never silently skipped.
    var interaction = ws.goalProjection && ws.goalProjection.interaction;
    if (!workStateHasSignal(work) && !ws.workDrawerOpen && !ws.isGenerating && !ws._retryState && !interaction) {
      while (slot.firstChild) slot.removeChild(slot.firstChild);
      slot.style.display = 'none';
      ws._workBarCache = null;
      return;
    }
    slot.style.display = 'block';

    var signature = workBarSignature(ws, work);
    var cache = ws._workBarCache;
    if (cache && cache.signature === signature && cache.mountedEl && slot.firstChild === cache.mountedEl) {
      renderWorkBarTick(ws);
      return;
    }

    while (slot.firstChild) slot.removeChild(slot.firstChild);
    var root = document.createElement('div');
    root.className = 'memda-workbar' + (ws.workDrawerOpen ? ' expanded' : '');

    if (interaction && interactionApi && typeof interactionApi.render === 'function') {
      externalInteractionClient(id);
      var compactInteraction = interactionApi.render(interaction, {
        compact: true,
        onAction: function(action, button, value, card) {
          dispatchExternalInteractionAction(id, action, button, value, card);
        },
      });
      if (compactInteraction) root.appendChild(compactInteraction);
    }

    var rail = document.createElement('div');
    rail.className = 'memda-workbar-rail';
    var kicker = document.createElement('span');
    kicker.className = 'memda-workbar-kicker';
    kicker.textContent = 'WORK';
    rail.appendChild(kicker);

    var counts = work.counts || {};
    // a provider retry is a live, falsifiable state — never a
    // transcript error (Codex will_retry rule) — shown FIRST and distinctly
    // (amber pulse) so the bar never quietly reads "running" while it's
    // actually reconnecting.
    if (ws._retryState) rail.appendChild(workChip('reconnecting', '', 'retrying'));
    if (ws._streamStale) rail.appendChild(workChip('resyncing', '', 'awaiting'));
    if (ws.isGenerating && Number(ws._viewBehindSeconds || 0) > 10) {
      rail.appendChild(workChip(
        'view ' + Math.round(Number(ws._viewBehindSeconds)) + 's behind',
        '',
        'lagging'
      ));
    }
    // An approval-blocked tool is shown FIRST and distinctly (amber) so the bar
    // never reads "running" for something that's actually waiting on the user.
    if (counts.awaitingPermission) rail.appendChild(workChip('awaiting approval', counts.awaitingPermission, 'awaiting'));
    if (counts.running) rail.appendChild(workChip('running', counts.running, 'active'));
    if (counts.shells) rail.appendChild(workChip('shell', counts.shells, 'shell'));
    if (counts.agents) rail.appendChild(workChip('agent', counts.agents, 'agent'));
    if (counts.tools) rail.appendChild(workChip('tool', counts.tools, 'tool'));
    if (counts.skills) rail.appendChild(workChip('skill', counts.skills, 'skill'));
    // (queued count intentionally omitted — queued prompts now render inline as
    // pending bubbles + a status line above the composer, not as a work-bar chip)
    if (!counts.running && !counts.awaitingPermission && work.recent && work.recent.length) rail.appendChild(workChip('recent', work.recent.length, 'done'));
    var isolationLabel = workIsolationLabel(work.isolation);
    if (isolationLabel) rail.appendChild(workChip(isolationLabel, '', 'isolated'));
    root.appendChild(rail);

    // a silent running turn gets its own row here, under the last
    // user message (this bar lives inside that turn's response body).
    var heartbeatText = workBarHeartbeatLine(ws);
    if (heartbeatText) {
      var heartbeatRow = document.createElement('div');
      heartbeatRow.className = 'memda-workbar-heartbeat';
      heartbeatRow.textContent = heartbeatText;
      root.appendChild(heartbeatRow);
    }

    // Keep secondary diagnostics available without turning the default status
    // bar into a dashboard. Full runtime detail remains one click away in Manage.
    var diagnosticTitle = [];
    var usageText = formatUsageLine(ws.usage, false);
    if (usageText) diagnosticTitle.push(usageText);

    // Preserve liveness/retry detail in the compact bar's accessible tooltip.
    var retryLine = retryLivenessLine(ws._retryState, Date.now());
    if (ws._streamStale) {
      var staleTitle = 'Live updates stalled — resyncing…';
      if (Number(ws._viewBehindSeconds || 0) > 10) {
        staleTitle += ' · view ' + Math.round(Number(ws._viewBehindSeconds)) + 's behind';
      }
      diagnosticTitle.push(staleTitle);
    }
    if (retryLine) diagnosticTitle.push(retryLine);
    if (ws.isGenerating) {
      var liveLine = workLivenessLine({
        turnStartedAt: ws._turnStartedAt,
        executionPhase: ws._executionPhase,
        activeElapsedMs: ws._executionClock && (ws._executionClock.activeElapsedMs || ws._executionClock.active_elapsed_ms),
        lastActivityAt: ws._lastActivityAt,
        lastActivityLabel: ws._lastActivityLabel
      }, Date.now());
      if (liveLine) diagnosticTitle.push(liveLine);
    }
    if (ws._slowProvider) {
      var slowDetail = ws._slowProvider.detail || {};
      diagnosticTitle.push(ws._slowProvider.message
        || ('Provider still working · ' + formatElapsedClock(slowDetail.elapsedMs || 0)));
    }
    root.title = diagnosticTitle.join(' · ');
    if (diagnosticTitle.length) {
      root.setAttribute('aria-label', 'Work status. ' + diagnosticTitle.join('. '));
    }

    // Prefer the awaiting-approval task as the focus so its command shows in the
    // summary and the bar can offer Approve/Deny inline (the same action as the
    // permission card, so the user can act without scrolling to it).
    var awaitingTask = (work.active || []).filter(function(t) {
      return String(t && t.status || '').toLowerCase() === 'awaiting_permission';
    })[0] || null;

    var summary = document.createElement('div');
    summary.className = 'memda-workbar-summary' + (awaitingTask ? ' awaiting' : '');
    var focusTask = awaitingTask || (work.active && work.active[0]) || (work.recent && work.recent[0]) || null;
    var focusSummary = focusTask
      ? (focusTask.summary || focusTask.label || 'Runtime work updated')
      : 'Runtime work is idle.';
    var interactionPresentation = interaction && interactionApi && interactionApi.presentation(interaction);
    summary.textContent = interactionPresentation
      ? interactionPresentation.detail
      : (awaitingTask
      ? String(focusSummary).replace(/^Awaiting approval:\s*/i, '')
      : focusSummary);
    summary.title = interactionPresentation ? interactionPresentation.title : focusSummary;
    root.appendChild(summary);

    var permId = awaitingTask && awaitingTask.metadata && awaitingTask.metadata.permId;
    if (permId) {
      var duplicate = document.getElementById('memda-perm-' + String(permId));
      var duplicateResolved = duplicate && duplicate.classList && duplicate.classList.contains('resolved');
      if (duplicate && !duplicateResolved && duplicate.parentNode
          && typeof duplicate.parentNode.removeChild === 'function') {
        duplicate.parentNode.removeChild(duplicate);
      }
    }
    var controls = document.createElement('div');
    controls.className = 'memda-workbar-controls';
    if (permId) {
      var awaitingMeta = (awaitingTask && awaitingTask.metadata) || {};
      var awaitingSource = Object.assign({
        permId: permId,
        tool: (awaitingTask && awaitingTask.name) || 'run_shell',
        turnId: awaitingTask.turnId || awaitingMeta.turnId || '',
      }, awaitingMeta);
      var permissionState = rememberPermissionState(id, awaitingSource);
      var permActions = document.createElement('div');
      permActions.className = 'memda-workbar-perm-actions';
      permissionCardActions(awaitingSource).forEach(function(opt) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'memda-workbar-perm-btn ' + (opt.action === 'deny' ? 'deny' : 'allow');
        btn.textContent = opt.label;
        btn.disabled = Boolean(permissionState && ['submitting', 'forwarding', 'resolved', 'denied', 'expired'].includes(permissionState.state));
        btn.onclick = function() {
          dispatchPermissionResolution(id, awaitingSource, opt.action);
        };
        permActions.appendChild(btn);
      });
      if (permissionState && permissionState.state === 'error') {
        var errorStatus = document.createElement('span');
        errorStatus.className = 'memda-workbar-permission-error';
        errorStatus.textContent = 'Decision not submitted. Choose an action to retry.';
        permActions.appendChild(errorStatus);
      }
      controls.appendChild(permActions);
    }

    var actions = document.createElement('div');
    actions.className = 'memda-workbar-actions';
    var manage = document.createElement('button');
    manage.type = 'button';
    manage.className = 'memda-workbar-manage';
    manage.textContent = ws.workDrawerOpen ? 'Hide' : 'Manage';
    manage.onclick = function() {
      var latest = getState(id);
      if (!latest) return;
      latest.workDrawerOpen = !latest.workDrawerOpen;
      renderWorkBar(id);
    };
    actions.appendChild(manage);
    if (work.active && work.active.some(function(task) { return task.kind === 'turn'; })) {
      var stop = document.createElement('button');
      stop.type = 'button';
      stop.className = 'memda-workbar-stop';
      stop.textContent = 'Stop';
      stop.onclick = function() { dispatchMemdaCancel(id); };
      actions.appendChild(stop);
    }
    controls.appendChild(actions);
    root.appendChild(controls);
    if (ws.workDrawerOpen) renderWorkDrawer(id, root, work);
    var sharedPrimitives = window.CTM_AGENT_UI_FLAGS && window.CTM_AGENT_UI_FLAGS.sharedRenderer === false ? null : window.AgentUIPrimitives;
    var mountedEl;
    if (sharedPrimitives && typeof sharedPrimitives.createWorkState === 'function') {
      mountedEl = sharedPrimitives.createWorkState(work, { className: 'memda-workbar-shared', contentNode: root });
      slot.appendChild(mountedEl);
    } else {
      mountedEl = root;
      slot.appendChild(root);
    }
    // cache the signature plus refs to the ticking text nodes so the
    // next call (typically the 1s liveness tick) can update in place instead
    // of rebuilding.
    ws._workBarCache = {
      signature: signature,
      mountedEl: mountedEl,
      liveLineEl: null,
      retryLineEl: null,
      staleLineEl: null,
      drawerLiveLineEl: root.querySelector
        ? root.querySelector('.memda-work-drawer-liveness')
        : null,
      heartbeatLineEl: root.querySelector
        ? root.querySelector('.memda-workbar-heartbeat')
        : null,
    };
  }

  function workIsolationLabel(isolation) {
    if (!isolation || typeof isolation !== 'object') return '';
    var mode = String(isolation.mode || isolation.kind || '').trim().toLowerCase();
    if (mode === 'worktree' || mode === 'container' || mode === 'sandbox') return mode;
    return isolation.isolated === true ? 'isolated' : '';
  }

  function confirmCancelActiveRun(id, event) {
    var ws = getState(id);
    if (!ws || !ws.isGenerating || _cancelConfirmationOpen) return false;
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    _cancelConfirmationOpen = true;
    var accepted = false;
    try {
      accepted = window.confirm('Stop the current Memda run?');
    } finally {
      _cancelConfirmationOpen = false;
    }
    if (!accepted) return true;
    dispatchMemdaCancel(id);
    return true;
  }

  // Client counterpart — server.js's handleMemdaCancel now sends exactly one
  // memda-cancel-ack per cancel request (delivered / alreadyIdle / message),
  // even when there was nothing to cancel. Before this handler existed the
  // client dispatched no 'memda-cancel-ack' case at all (index.html) — the
  // frame arrived and was silently dropped, so the Stop button's outcome was
  // never visible even once the server started sending it. `delivered:true` needs no
  // extra UI (the existing turn-stopping broadcast already reflects it);
  // `alreadyIdle:true` is a benign no-op; anything else is a genuine failure.
  function handleCancelAck(msg) {
    if (!msg || !msg.id) return;
    if (msg.delivered || msg.alreadyIdle) return;
    if (typeof toast === 'function') {
      toast(msg.message || 'Could not stop the run — try again.', {
        type: 'error', key: 'memda-cancel-ack:' + msg.id, sessionId: msg.id,
      });
    }
  }

  function hasEscapeDismissibleMemdaUi() {
    var commandPicker = _memdaCommandPickerOpenId
      ? memdaCommandPicker(_memdaCommandPickerOpenId)
      : null;
    if (commandPicker && !commandPicker.hidden) return true;
    if (window.CtmModelPicker && window.CtmModelPicker.isOpen()) return true;
    return false;
  }

  function handleGlobalEscape(id, event) {
    if (!id || !event || event.defaultPrevented) return false;
    if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey) return false;
    if (hasEscapeDismissibleMemdaUi()) return false;
    return confirmCancelActiveRun(id, event);
  }

  function handleWorkState(msg) {
    var id = msg && (msg.sessionId || msg.id);
    if (!id) return;
    var ws = getState(id);
    if (!ws) return;
    ws.workState = normalizeWorkState(msg.state || msg.workState || msg, id);
    var projectionApi = goalProjectionApi();
    if (projectionApi && typeof projectionApi.merge === 'function' && ws.workState.goal) {
      ws.goalProjection = projectionApi.merge(ws.goalProjection, ws.workState.goal);
    }
    // Keep the last-known runtimeTurnId while the turn is still live even if a
    // race delivers a snapshot without it (e.g. between turn-task upsert and the
    // next push) — Interject/soft-send need a stable id for the whole turn.
    if (ws.workState.runtimeTurnId) {
      ws._activeRuntimeTurnId = ws.workState.runtimeTurnId;
    } else if (!workStateHasActiveWork(ws.workState)) {
      ws._activeRuntimeTurnId = '';
    }
    var parkedTask = (ws.workState.active || []).find(function(task) {
      return String(task && task.status || '').toLowerCase() === 'awaiting_permission';
    }) || null;
    if (parkedTask) {
      var parkedMetadata = parkedTask.metadata || {};
      ws._executionPhase = parkedMetadata.executionPhase || parkedMetadata.execution_phase || 'awaiting_permission';
      ws._executionClock = parkedMetadata.clock || ws._executionClock || null;
    } else if (ws._executionPhase === 'awaiting_permission' || ws._executionPhase === 'draining_to_park') {
      ws._executionPhase = '';
      ws._executionClock = null;
    }
    if (!workStateHasActiveWork(ws.workState)) {
      var outbox = promptOutbox();
      if (outbox && typeof outbox.releasePark === 'function') {
        outbox.releasePark(id, promptOutboxDrainControls(id));
      }
    }
    var generatingForMs = Date.now() - Number(ws._turnStartedAt || Date.now());
    if (memdaGenerationReconcileEnabled()
        && ws.isGenerating
        && generatingForMs > MEMDA_GENERATION_RECONCILE_GRACE_MS
        && !workStateHasActiveWork(ws.workState)) {
      setMemdaGenerating(id, ws, false);
      updateSendButton(id, false);
      requestHistory(id, 'memda-generation-reconcile', { force: true });
      _updateMemdaInterruptedBanner(id);
    }
    syncTerminalActionAvailability(id);
    renderGoalStrip(id);
    renderWorkBar(id);
    _updateMemdaInterruptedBanner(id);
  }

  function queueApiUrl(path) {
    return path;
  }

  function queueItemIsActive(item) {
    var status = String(item && item.status || 'pending').toLowerCase();
    return status !== 'sent' && status !== 'skipped';
  }

  function activeQueueItems(queue) {
    var items = queue && Array.isArray(queue.items) ? queue.items : [];
    return items.filter(queueItemIsActive);
  }

  function selectedQueueItem(queue) {
    if (!queue) return null;
    var items = queue.items || [];
    var current = items[queue.currentIndex];
    if (queueItemIsActive(current)) return current;
    var active = activeQueueItems(queue);
    return active.length ? active[0] : null;
  }

  function queueTitleForText(text) {
    var compact = String(text || '').replace(/\s+/g, ' ').trim();
    return compact ? compact.slice(0, 88) : 'Queued prompt';
  }

  function queueStateRevisionValue(value) {
    var raw = Number(value && value.revision);
    return Number.isFinite(raw) ? raw : null;
  }

  function shouldApplyQueueState(ws, msg) {
    if (!ws || !msg || !msg.sessionId) return true;
    var current = ws.queueState;
    if (!current || current.sessionId !== msg.sessionId) return true;
    var nextRevision = queueStateRevisionValue(msg);
    var currentRevision = queueStateRevisionValue(current);
    if (nextRevision === null || currentRevision === null) return true;
    return nextRevision >= currentRevision;
  }

  function normalizeQueueImage(att, idx) {
    att = att || {};
    return {
      type: att.type || 'image',
      name: att.name || att.filename || ('image-' + (idx + 1) + '.png'),
      filename: att.filename || att.name || '',
      data: att.data || '',
      label: att.label || ('[Image #' + (idx + 1) + ']'),
      url: att.url || '',
      path: att.path || att.file_path || '',
      mediaType: att.mediaType || att.mimeType || '',
      imageWidth: att.imageWidth || null,
      imageHeight: att.imageHeight || null,
      originalWidth: att.originalWidth || null,
      originalHeight: att.originalHeight || null,
      resizedForProvider: !!att.resizedForProvider
    };
  }

  // POST a queue action (next/mode/remove…) and refresh the inline UI.
  function queuePostAction(id, action, payload) {
    var ws = getState(id);
    return fetch(queueApiUrl('/api/queues/' + encodeURIComponent(id) + '/' + action), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + ((state && state.token) || '') },
      body: payload ? JSON.stringify(payload) : undefined,
    }).then(function(r) { return r.ok ? r.json() : null; })
      .then(function(data) { if (data && ws) { ws.queueState = data; renderQueuePreview(id); } })
      .catch(function(error) {
        console.warn('[memda-queue] action failed:', action, error && error.message || error);
        if (typeof toast === 'function') toast('Queue action failed. Try again.', {
          type: 'error', key: 'memda-queue-action-failed:' + id + ':' + action,
        });
        return null;
      });
  }

  function removeQueuedItem(id, itemId, activeCount) {
    // Removing the last active item == cancel the whole queue (clears state cleanly).
    if (activeCount <= 1) { cancelQueuedMessages(id); return; }
    queuePostAction(id, 'remove', { itemId: itemId });
  }

  // Edit a queued prompt: pull its text + images back into the composer and drop
  // it from the queue, so the user re-sends after tweaking.
  function editQueuedItem(id, item, activeCount) {
    var ws = getState(id);
    if (!ws) return;
    var container = document.getElementById('memda-session-' + id);
    var textarea = container && container.querySelector('.memda-input');
    if (textarea) {
      textarea.value = String(item.text || '');
      if (typeof syncComposerChrome === 'function') syncComposerChrome(id, textarea);
    }
    ws.inputAttachments = (Array.isArray(item.images) ? item.images : []).map(function(im, i) { return normalizeQueueImage(im, i); });
    renderComposerAttachments(id);
    removeQueuedItem(id, item.id, activeCount);
    focusInput(id);
  }

  async function interjectQueuedItem(id, item) {
    var ws = getState(id);
    if (!ws || !ws.isGenerating || !item) return;
    var text = String(item.text || item.title || '').trim();
    var attachments = Array.isArray(item.images) ? item.images.map(function(im, i) { return normalizeQueueImage(im, i); }) : [];
    var outbound = appendAttachmentReferences(text || 'Please use the attached files.', attachments);
    if (!outbound.trim()) return;
    try {
      var response = await fetch('/api/memda/coding/steer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + ((state && state.token) || '') },
        body: JSON.stringify({
          // send the runtimeTurnId Memda's CodingRunController keys
          // activeRuns/inputQueues by, not the CTM session id — the id-space
          // mismatch made every Interject a structural 409. Fall back to id only
          // if the server hasn't pushed a work-state with runtimeTurnId yet (the
          // steer will still miss then, same as before this fix).
          codingRunId: ws._activeRuntimeTurnId || id,
          ctmSessionId: sessionRuntimeHelpers().currentDurableInterjectSessionId(id, ws),
          text: outbound,
          source: 'interject',
          clientMessageId: item.clientMessageId || item.client_message_id || item.id || '',
        }),
      });
      var body = await response.json().catch(function() { return {}; });
      if (!response.ok) throw new Error(body.error || 'Soft interject unavailable');
      // Remove only after the coding runtime accepted the correction. The runtime
      // also receives the queue item's stable id, so a retry cannot inject it twice.
      ws._deliveredQueueItemIds = ws._deliveredQueueItemIds || {};
      ws._deliveredQueueItemIds[item.id] = true;
      await queuePostAction(id, 'remove', { itemId: item.id });
      if (typeof toast === 'function') toast('Queued correction sent to the active turn', { type: 'info' });
    } catch (error) {
      if (typeof toast === 'function') toast(error && error.message || 'Failed to interject', { type: 'error', key: 'memda-soft-interject-failed:' + id, sessionId: id });
    }
  }

  // appends the "Session interrupted — Send as resume / Edit"
  // affordance under each stranded queue item's own row. The shared queue
  // renderer (agent-ui-primitives.js, out of this feature's scope) already
  // gives each item a stable `<li data-item-id>` row — this only appends a
  // companion line to it, never touches that file.
  function appendStrandedQueueBanners(queueEl, id, items, terminal) {
    var rows = queueEl.querySelectorAll('.agent-ui-queue-item');
    Array.prototype.forEach.call(rows, function(row) {
      var itemId = row.dataset.itemId;
      var item = items.filter(function(it) { return String(it.id) === String(itemId); })[0];
      if (!item) return;
      var banner = document.createElement('div');
      banner.className = 'memda-queue-stranded-banner';
      var label = document.createElement('span');
      label.textContent = 'Session interrupted — ';
      banner.appendChild(label);
      var resumeBtn = document.createElement('button');
      resumeBtn.type = 'button';
      resumeBtn.className = 'memda-queue-stranded-action';
      resumeBtn.textContent = 'Send as resume';
      resumeBtn.addEventListener('click', function() { sendQueuedItemAsResume(id, item, terminal, resumeBtn); });
      banner.appendChild(resumeBtn);
      var sep = document.createElement('span');
      sep.textContent = ' / ';
      banner.appendChild(sep);
      var editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'memda-queue-stranded-action';
      editBtn.textContent = 'Edit';
      editBtn.addEventListener('click', function() { editQueuedItem(id, item, items.length); });
      banner.appendChild(editBtn);
      row.appendChild(banner);
    });
  }

  // The provider-neutral projection is the sole queue renderer. Memda owns
  // queue state and composer drafts, but not a second queue-card DOM grammar.
  function renderQueuePreview(id) {
    var ws = getState(id);
    var slot = document.getElementById('memda-queue-preview-' + id);
    if (!ws || !slot) return;
    while (slot.firstChild) slot.removeChild(slot.firstChild);

    var queue = ws.queueState;
    var active = activeQueueItems(queue);
    if (!queue || queue.status === 'idle' || queue.status === 'done' || active.length === 0) {
      slot.style.display = 'none';
      return;
    }
    var mode = String(queue.mode || 'auto').toLowerCase();
    var sharedPrimitives = window.AgentUIPrimitives;
    if (!sharedPrimitives || typeof sharedPrimitives.createQueue !== 'function') {
      throw new Error('Shared agent queue renderer is unavailable');
    }
    // a session whose last turn ended abnormally must
    // not silently auto-send (or hide) anything still queued against it —
    // stranded items get the resume/edit affordance below instead of
    // quietly waiting to be auto-sent once the session looks idle again.
    var strandedTurn = !ws.isGenerating ? lastTerminalActivityMessage(ws) : null;
    var strandedTerminal = strandedTurn && strandedTurn.metadata
      ? (strandedTurn.metadata.terminal || (strandedTurn.metadata.stopReason ? { stopReason: strandedTurn.metadata.stopReason } : null))
      : null;
    var stranded = decideStrandedQueue(strandedTerminal, active.length > 0);
    var sharedQueue = sharedPrimitives.createQueue(Object.assign({}, queue, { items: active, mode: mode }), {
        className: 'memda-queue-status',
        allowInterject: ws.isGenerating === true,
        onAction: function(action, payload) {
          if (action === 'cancel-all') return cancelQueuedMessages(id);
          if (action === 'interject' && payload && payload.item) return interjectQueuedItem(id, payload.item);
          if (action === 'edit' && payload && payload.item) {
            var composer = document.getElementById('memda-input-' + id);
            if (composer) { composer.value = payload.item.text || payload.item.title || ''; composer.focus(); }
            return queuePostAction(id, 'remove', { itemId: payload.item.id });
          }
          if (action === 'reorder' && payload && payload.itemId) {
            var order = active.map(function(item) { return String(item.id); });
            var from = order.indexOf(String(payload.itemId));
            var to = Math.max(0, Math.min(order.length - 1, from + Number(payload.direction || 0)));
            if (from >= 0 && from !== to) order.splice(to, 0, order.splice(from, 1)[0]);
            return queuePostAction(id, 'reorder', { order: order });
          }
          return queuePostAction(id, action, payload);
        },
    });
    if (stranded) appendStrandedQueueBanners(sharedQueue, id, active, strandedTerminal);
    slot.style.display = 'block';
    slot.appendChild(sharedQueue);
  }

  function handleQueueState(msg) {
    var id = msg && (msg.sessionId || msg.id);
    if (!id) return;
    var ws = getState(id);
    if (!ws) return;
    if (!shouldApplyQueueState(ws, msg)) return;
    ws.queueState = msg;
    renderQueuePreview(id);
  }

  async function cancelQueuedMessages(id) {
    var ws = getState(id);
    try {
      var res = await fetch(queueApiUrl('/api/queues/' + encodeURIComponent(id)), {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer ' + ((state && state.token) || '') }
      });
      if (!res.ok) throw new Error('Queue cancel failed');
      if (ws) {
        ws.queueState = { sessionId: id, status: 'idle', items: [] };
        renderQueuePreview(id);
      }
      if (typeof toast === 'function') toast('Queued prompts cancelled', { type: 'info', duration: 1800 });
    } catch (err) {
      if (typeof toast === 'function') toast(err && err.message ? err.message : 'Queue cancel failed', { type: 'error', key: 'memda-queue-cancel-failed:' + id, sessionId: id });
    }
  }

  async function queueOutboundMessage(id, text, attachments, options) {
    options = options || {};
    var ws = options.capturedWs === undefined ? getState(id) : options.capturedWs;
    if (options.capturedWs !== undefined && !isCapturedMemdaStateCurrent(id, ws)) {
      return privatePromptUnavailable(options.messageUuid || '');
    }
    if (!ws) return { ok: false, error: 'Memda session is not connected' };
    if (ws.isQueueingMessage) return { ok: false, error: 'Already queueing this prompt' };
    attachments = Array.isArray(attachments) ? attachments : [];
    text = String(text || '').trim();
    if (!text && !attachments.length) return { ok: false, error: 'Message is empty' };
    if (!text && attachments.length) text = attachments.length === 1
      ? 'Please use the attached image.'
      : 'Please use the attached images.';

    var queueText = options.outboundText || appendAttachmentReferences(text, attachments);
    var clientMessageId = options.messageUuid || newClientMessageId();
    var outbox = options.capturedOutbox === undefined ? promptOutbox() : options.capturedOutbox;
    if (options.outboxAdmitted !== true && !appendPromptToOutbox(outbox, id, text, attachments, clientMessageId)) return privatePromptUnavailable(clientMessageId);
    if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)) return privatePromptUnavailable(clientMessageId);
    if (options.outboxAttemptMarked !== true && !markPromptInflight(outbox, id, clientMessageId)) return privatePromptUnavailable(clientMessageId);
    if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)) return privatePromptUnavailable(clientMessageId);
    ws.isQueueingMessage = true;
    var abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timeout = abortController ? setTimeout(function() { abortController.abort(); }, 15000) : null;
    try {
      var res = await fetch(queueApiUrl('/api/queues'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + ((state && state.token) || '')
        },
        signal: abortController ? abortController.signal : undefined,
        body: JSON.stringify({
          sessionId: id,
          mode: 'auto',
          append: true,
          strategy: 'append',
          autoStart: true,
          items: [{
            id: clientMessageId,
            clientMessageId: clientMessageId,
            title: queueTitleForText(text || queueText),
            text: queueText,
            images: attachments.map(normalizeQueueImage)
          }]
        })
      });
      if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)) return privatePromptUnavailable(clientMessageId);
      var data = await res.json().catch(function() { return {}; });
      if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)) return privatePromptUnavailable(clientMessageId);
      if (!res.ok || !data || !data.sessionId) throw new Error((data && data.error) || 'Failed to queue prompt');
      if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)) return privatePromptUnavailable(clientMessageId);
      ws.queueState = data;
      renderQueuePreview(id);
      if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)) return privatePromptUnavailable(clientMessageId);
      if (outbox) outbox.markQueued(id, clientMessageId);
      if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)) return privatePromptUnavailable(clientMessageId);
      if (options.recordHistory !== false) recordInputHistory(ws, text, attachments);
      if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)) return privatePromptUnavailable(clientMessageId);
      return { ok: true, state: data, clientMessageId: clientMessageId };
    } catch (err) {
      if (outbox && promptOutboxIsCurrent(outbox) && isCapturedMemdaStateCurrent(id, ws)) outbox.fail(id, clientMessageId, err && err.name === 'AbortError' ? 'queue_post_timeout' : 'queue_post_failed', true);
      if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)) return privatePromptUnavailable(clientMessageId);
      return { ok: false, error: err && err.message ? err.message : String(err || 'Failed to queue prompt') };
    } finally {
      if (timeout) clearTimeout(timeout);
      if (state.sessions.get(id) && state.sessions.get(id).memdaState === ws) ws.isQueueingMessage = false;
    }
  }

  // Stable id for a user message generated client-side at send time. Shared by the
  // optimistic bubble, the durable jsonl record (the server honors it as the message
  // uuid), and any echo — so every render path reconciles to one bubble by id.
  function newClientMessageId() {
    try {
      if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') {
        return 'umsg-' + crypto.randomUUID();
      }
    } catch (_) {}
    return 'umsg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function promptOutbox() {
    if (typeof window === 'undefined' || window.CTM_PROMPT_OUTBOX === false) return null;
    return window.CTMPromptOutbox && typeof window.CTMPromptOutbox.append === 'function'
      ? window.CTMPromptOutbox : null;
  }

  function promptOutboxIsCurrent(captured) {
    if (!captured) return promptOutbox() === null;
    if (promptOutbox() !== captured) return false;
    if (typeof captured.isCurrent !== 'function') return true;
    try {
      if (captured.isCurrent() !== true) return false;
      return promptOutbox() === captured;
    } catch (_) { return false; }
  }

  function isCapturedMemdaStateCurrent(id, capturedWs) {
    var session = state.sessions.get(id);
    return !!session && session.memdaState === capturedWs;
  }

  function appendPromptToOutbox(outbox, id, text, attachments, clientMessageId) {
    if (!outbox) return true;
    if (!promptOutboxIsCurrent(outbox)) return false;
    var entry;
    try { entry = outbox.append(id, text, attachments, { clientMessageId: clientMessageId }); }
    catch (_) { return false; }
    return !!(entry && String(entry.clientMessageId || '') === String(clientMessageId)
      && String(entry.sessionId || '') === String(id) && promptOutboxIsCurrent(outbox));
  }

  function markPromptInflight(outbox, id, clientMessageId) {
    if (!outbox) return true;
    if (!promptOutboxIsCurrent(outbox)) return false;
    var marked = false;
    try { marked = outbox.markInflight(id, clientMessageId) === true; } catch (_) { marked = false; }
    return marked && promptOutboxIsCurrent(outbox);
  }

  function privatePromptUnavailable(clientMessageId) {
    return { ok: false, error: 'private_prompt_unavailable', clientMessageId: clientMessageId };
  }

  function showComposerRunHint(id, text) {
    var hint = document.getElementById('memda-composer-busy-hint-' + id);
    if (!hint) return;
    hint.textContent = text || 'Run in progress. Press Enter to queue, use Interject now to interrupt, or Stop to cancel.';
    hint.hidden = false;
  }

  function clearComposerRunHint(id) {
    var hint = document.getElementById('memda-composer-busy-hint-' + id);
    if (hint) hint.hidden = true;
  }

  function sendOutboundMessageNow(id, text, attachments, options, prepared) {
    var ws = options.capturedWs === undefined ? getState(id) : options.capturedWs;
    if (options.capturedWs !== undefined && !isCapturedMemdaStateCurrent(id, ws)) {
      return privatePromptUnavailable(options.messageUuid || '');
    }
    if (!ws) {
      if (window.CTMPromptSubmission && typeof window.CTMPromptSubmission.handleInputDropped === 'function') {
        window.CTMPromptSubmission.handleInputDropped({
          id: id, clientMessageId: options.messageUuid || '', reason: 'session_closed'
        });
      }
      return { ok: false, error: 'Memda session is no longer connected' };
    }
    if (ws.isGenerating && options.outboxRetry !== true) {
      showComposerRunHint(id);
      if (window.CTMPromptSubmission && typeof window.CTMPromptSubmission.handleInputDropped === 'function') {
        window.CTMPromptSubmission.handleInputDropped({
          id: id, clientMessageId: options.messageUuid || '', reason: 'busy_after_preflight'
        });
      }
      return { ok: false, error: 'Memda became busy before the prompt was submitted' };
    }

    // One id for this user message, threaded to the optimistic bubble + the server
    // (which uses it as the jsonl uuid) so optimistic, durable, and echo share identity.
    var clientMessageId = options.messageUuid || newClientMessageId();
    var activeOutbox = options.capturedOutbox === undefined ? promptOutbox() : options.capturedOutbox;
    if (!promptOutboxIsCurrent(activeOutbox) || !isCapturedMemdaStateCurrent(id, ws)) return privatePromptUnavailable(clientMessageId);
    if (activeOutbox && options.outboxAttemptMarked !== true && !markPromptInflight(activeOutbox, id, clientMessageId)) return privatePromptUnavailable(clientMessageId);
    if (!promptOutboxIsCurrent(activeOutbox) || !isCapturedMemdaStateCurrent(id, ws)) return privatePromptUnavailable(clientMessageId);
    if (!prepared || !promptOutboxIsCurrent(activeOutbox) || !isCapturedMemdaStateCurrent(id, ws)) return privatePromptUnavailable(clientMessageId);
    if (options.recordHistory !== false) recordInputHistory(ws, text, attachments);
    if (!promptOutboxIsCurrent(activeOutbox) || !isCapturedMemdaStateCurrent(id, ws)) return privatePromptUnavailable(clientMessageId);
    if (options.appendUser !== false) {
      appendUserMessageToSession(id, text, attachments, options.timestamp, clientMessageId);
    }
    if (!promptOutboxIsCurrent(activeOutbox) || !isCapturedMemdaStateCurrent(id, ws)) return privatePromptUnavailable(clientMessageId);

    var model = normalizeSessionModelId(ws.selectedModel || '');
    var modelItem = findModelItem(model) || findModelItem(ws.selectedModelRegistryId || '');
    var session = state.sessions.get(id);
    var meta = (session && session.meta) || {};
    var provider = ws.selectedModelProviderType
      || (modelItem ? modelItem.provider : (model && model === meta.model_id ? (meta.model_provider || '') : ''));
    var modelPinned = !!(ws._modelManual && model);
    var transportAccepted = send({
      type: 'memda-message',
      id: id,
      text: prepared.outboundText,
      // Keep attachments that carry either inline base64 OR a disk reference.
      // A reloaded branch message has no `data` (branchSafeAttachments strips
      // it), but the image is still on disk — the server rehydrates the base64
      // from path/url/filename via _hydrateMemdaAttachment.
      attachments: attachments.filter(function(a) {
        return a && (a.data || a.url || a.path || a.file_path || a.filename);
      }).map(function(a) {
        return {
          type: a.type || 'image',
          name: a.name || a.filename || 'image.png',
          filename: a.filename || a.name || '',
          data: a.data || '',
          label: a.label || undefined,
          url: a.url || '',
          path: a.path || a.file_path || '',
          mediaType: a.mediaType || a.mimeType || '',
          imageWidth: a.imageWidth || null,
          imageHeight: a.imageHeight || null,
          originalWidth: a.originalWidth || null,
          originalHeight: a.originalHeight || null,
          resizedForProvider: !!a.resizedForProvider
        };
      }),
      model: model,
      provider: provider,
      modelPinned: modelPinned,
      reasoningEffort: ws.selectedReasoningEffort || undefined,
      allowProviderFallback: !modelPinned,
      smartRouting: smartRoutingPayloadForMessage(ws),
      contextSessionId: resolveContextSessionId(id),
      contextMessages: Array.isArray(options.contextMessages)
        ? options.contextMessages.map(function(message) {
          var contextMessage = { role: message.role, content: messageContentForContext(message) };
          if (message.uuid || message.id) {
            contextMessage.id = message.uuid || message.id;
            contextMessage.uuid = message.uuid || message.id;
          }
          if (message.displayParentUuid !== undefined) contextMessage.parentUuid = message.displayParentUuid;
          else if (message.parentUuid !== undefined) contextMessage.parentUuid = message.parentUuid;
          return contextMessage;
        }).filter(function(message) { return message.role === 'user' || message.role === 'assistant'; })
        : contextMessagesForModel(ws, prepared.outboundText),
      // Stable user-message id: the server appends the jsonl user record with this uuid,
      // so the optimistic bubble, the durable record, and any echo all share one identity.
      clientMessageId: clientMessageId,
      // Branch-edit resend: tell the server to append the edited prompt as a
      // SIBLING of the node it replaces (parentUuid = edited node's parent), so
      // the append-only jsonl records the branch. Only set under the tree flag.
      branchEdit: options.branchEdit === true,
      parentUuid: options.branchEdit === true ? (options.parentUuid != null ? options.parentUuid : null) : undefined,
      contextPolicy: options.contextPolicy || (options.branchEdit === true
        ? (options.parentUuid ? 'inherit_parent_context' : 'inherit_session_checkpoint')
        : 'inherit_parent_context'),
      branchId: options.branchId || '',
      forkedFromMessageId: options.forkedFromMessageId || '',
      retryOfMessageId: options.retryOfMessageId || '',
      // Resume: the interrupted turn id, when known, so the server/
      // orchestrator can thread interruption context into this "continue"
      // turn if it chooses to. Wire-shape only — reading it is server-side.
      resumeOfTurnId: options.resumeOfTurnId || ''
    });

    if (!transportAccepted) {
      var unavailableOutbox = activeOutbox;
      if (unavailableOutbox) unavailableOutbox.fail(id, clientMessageId, 'socket_closed', true);
      return { ok: false, error: 'Memda connection is unavailable', clientMessageId: clientMessageId };
    }

    setMemdaGenerating(id, ws, true);
    updateSendButton(id, true);
    updateHeaderStats(id);
    // stays 'inflight' under its ackDeadlineAt (markInflight above) — no scheduleRetry.
    return { ok: true, clientMessageId: clientMessageId };
  }

  async function sendOutboundMessage(id, text, attachments, options) {
    options = options || {};
    attachments = Array.isArray(attachments) ? attachments : [];
    text = String(text || '').trim();
    if (!text && !attachments.length) return { ok: false, error: 'Message is empty' };
    if (!text && attachments.length) text = attachments.length === 1
      ? 'Please use the attached image.'
      : 'Please use the attached images.';

    var outboundText = options.outboundText || appendAttachmentReferences(text, attachments);
    var clientMessageId = options.messageUuid || newClientMessageId();
    options = Object.assign({}, options, { messageUuid: clientMessageId });
    var outbox = promptOutbox();
    if (!appendPromptToOutbox(outbox, id, text, attachments, clientMessageId)) return privatePromptUnavailable(clientMessageId);
    var ws = getState(id);
    if (!ws) {
      if (outbox) outbox.fail(id, clientMessageId, 'session_closed', true);
      return { ok: false, error: 'Memda session is not connected', clientMessageId: clientMessageId };
    }
    options.capturedOutbox = outbox;
    options.capturedWs = ws;
    if (ws.isGenerating) {
      showComposerRunHint(id);
      var queuedResult = await queueOutboundMessage(id, text, attachments, {
        messageUuid: clientMessageId,
        outboundText: outboundText,
        recordHistory: options.recordHistory,
        capturedOutbox: outbox,
        capturedWs: ws,
        outboxAdmitted: true,
      });
      // a caller that thinks it's resuming/sending directly (e.g.
      // resumeTerminalTurn) needs to know this became a queued prompt instead,
      // so its button can SAY so rather than claiming the turn just resumed.
      if (queuedResult && queuedResult.ok) queuedResult.queued = true;
      return queuedResult;
    }
    if (ws.isPreparingLocation) {
      if (outbox) outbox.fail(id, clientMessageId, 'location_preflight_busy', true);
      return { ok: false, error: 'Memda is preparing location context', clientMessageId: clientMessageId };
    }
    ws.isPreparingLocation = true;
    try {
      try {
        await maybePrepareLocationForMessage(outboundText);
      } catch (err) {
        if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)) return privatePromptUnavailable(clientMessageId);
        console.warn('[memda-session] Location preflight failed; sending without browser location:', err && err.message || err);
      }
      if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)) return privatePromptUnavailable(clientMessageId);
      var result = sendOutboundMessageNow(id, text, attachments, options, { outboundText: outboundText });
      if (!result.ok && outbox && promptOutboxIsCurrent(outbox)) outbox.fail(id, clientMessageId, result.error || 'transport_unavailable', true);
      return result;
    } finally {
      if (state.sessions.get(id) && state.sessions.get(id).memdaState === ws) ws.isPreparingLocation = false;
    }
  }

  // ⌘/Ctrl+Enter — idle sends normally; while generating it soft-interrupts only
  // the provider sampling request and folds the correction into the same run.
  // Hard Stop remains a separate action and still cancels the whole run.
  async function sendNow(id) {
    var ws = getState(id);
    if (!ws || !ws.isGenerating) { sendMessage(id); return; }
    var container = document.getElementById('memda-session-' + id);
    var textarea = container && container.querySelector('.memda-input');
    if (!textarea) return;
    var text = textarea.value.trim();
    var attachments = (ws.inputAttachments || []).slice();
    if (!text && !attachments.length) return;
    var outbound = appendAttachmentReferences(text || 'Please use the attached files.', attachments);
    var clientMessageId = newClientMessageId();
    var outbox = promptOutbox();
    if (!appendPromptToOutbox(outbox, id, text, attachments, clientMessageId)) return;
    if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)
      || !markPromptInflight(outbox, id, clientMessageId)
      || !promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)) return;
    try {
      var response = await fetch('/api/memda/coding/steer', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + ((state && state.token) || ''),
        },
        // same id-space fix as interjectQueuedItem above.
        body: JSON.stringify({ codingRunId: ws._activeRuntimeTurnId || id, ctmSessionId: sessionRuntimeHelpers().currentDurableInterjectSessionId(id, ws), text: outbound, source: 'interject', clientMessageId: clientMessageId }),
      });
      if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)) return;
      var body = await response.json().catch(function() { return {}; });
      if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)) return;
      if (!response.ok) throw new Error(body.error || 'Soft interject unavailable');
      if (outbox) outbox.markQueued(id, clientMessageId);
      if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)
        || document.getElementById('memda-session-' + id)?.querySelector('.memda-input') !== textarea) return;
      textarea.value = '';
      clearComposerDraft(id, textarea);
      syncComposerChrome(id, textarea);
      ws.inputAttachments = [];
      renderComposerAttachments(id);
      recordInputHistory(ws, text, attachments);
      if (typeof toast === 'function') toast('Correction sent to the active turn', { type: 'info' });
    } catch (error) {
      if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)) return;
      var queued = await queueOutboundMessage(id, text, attachments, {
        messageUuid: clientMessageId, capturedOutbox: outbox, outboxAdmitted: true,
        capturedWs: ws,
      });
      if (!promptOutboxIsCurrent(outbox) || !isCapturedMemdaStateCurrent(id, ws)
        || document.getElementById('memda-session-' + id)?.querySelector('.memda-input') !== textarea) return;
      if (queued.ok) {
        textarea.value = '';
        clearComposerDraft(id, textarea);
        syncComposerChrome(id, textarea);
        ws.inputAttachments = [];
        renderComposerAttachments(id);
        if (typeof toast === 'function') toast('Could not interject; your message is queued next', { type: 'info' });
      } else if (typeof toast === 'function') {
        if (outbox) outbox.fail(id, clientMessageId, queued.error || 'interject_failed', true);
        toast(error && error.message || queued.error || 'Failed to interject', { type: 'error', key: 'memda-interject-failed:' + id, sessionId: id });
      }
    }
  }

  async function sendMessage(id) {
    var container = document.getElementById('memda-session-' + id);
    if (!container) return;
    var textarea = container.querySelector('.memda-input');
    if (!textarea) return;
    var text = textarea.value.trim();
    var pe = promptEditorApi();
    if (pe && typeof pe.hideSlashPicker === 'function') pe.hideSlashPicker();

    var ws = getState(id);
    if (!ws) return;
    var capturedOutbox = promptOutbox();
    // Gate: don't send while a pasted image is still resizing/compressing —
    // otherwise the text fires without its attachment.
    if (hasPendingAttachments(ws)) {
      if (typeof toast === 'function') toast('Image still compressing — one moment…', { type: 'info' });
      return;
    }
    var attachments = (ws.inputAttachments || []).slice();
    if (ws.isGenerating) {
      var queued = await queueOutboundMessage(id, text, attachments, { capturedOutbox: capturedOutbox });
      if (!queued.ok) {
        if (queued.error !== 'Message is empty' && queued.error !== 'private_prompt_unavailable' && typeof toast === 'function') {
          toast(queued.error || 'Failed to queue prompt', { type: 'error', key: 'memda-queue-prompt-failed:' + id, sessionId: id });
        }
        return;
      }
      if (!promptOutboxIsCurrent(capturedOutbox) || getState(id) !== ws) return;
      textarea.value = '';
      clearComposerDraft(id, textarea);
      syncComposerChrome(id, textarea);
      ws.inputAttachments = [];
      renderComposerAttachments(id);
      focusInput(id);
      return;
    }

    var automaticRetry = automaticRetryPrompt(ws, text, attachments);
    var result = automaticRetry
      ? await sendOutboundMessage(id, text, attachments, {
        appendUser: false,
        recordHistory: false,
        retryOfMessageId: automaticRetry.uuid,
        contextMessages: ws._branchTree ? activePathFromHead(automaticRetry.uuid, ws._branchTree) : []
      })
      : await sendOutboundMessage(id, text, attachments);
    if (!result.ok || !promptOutboxIsCurrent(capturedOutbox) || getState(id) !== ws) return;

    // Clear input
    textarea.value = '';
    syncComposerChrome(id, textarea);
    ws.inputAttachments = [];
    renderComposerAttachments(id);

  }

  async function sendQueuedMessage(id, text, attachments) {
    attachments = Array.isArray(attachments) ? attachments : [];
    var result = await sendOutboundMessage(id, text, attachments, { outboundText: String(text || '') });
    if (!result.ok) throw new Error(result.error || 'Failed to send queued Memda message');
    return result;
  }

  function confirmPromptDelivery(id) {
    var container = document.getElementById('memda-session-' + id);
    var textarea = container && container.querySelector('.memda-input');
    if (textarea && !textarea.value) clearComposerDraft(id, textarea);
    // The `sent` status gave the outbox entry its stored-row id: pair it with the optimistic row, then reconcile so an ack landing after the durable row still settles it here.
    var ws = getState(id);
    var outbox = promptOutbox();
    if (ws && outbox) { sessionRuntimeHelpers().pairOptimisticPromptsWithStored(ws, outbox.list(id)); reconcileOutboxAgainstHistory(id); }
  }

  function restoreOutboxPrompt(id, entry, options) {
    options = options || {};
    var ws = getState(id);
    var container = document.getElementById('memda-session-' + id);
    var textarea = container && container.querySelector('.memda-input');
    if (!ws || !textarea || !entry) return false;
    if (textarea.value) return false;
    textarea.value = String(entry.text || '');
    ws.inputAttachments = Array.isArray(entry.attachments) ? entry.attachments.slice() : [];
    syncComposerChrome(id, textarea);
    renderComposerAttachments(id);
    if (options.focus !== false) focusInput(id);
    return true;
  }

  function hydratePromptOutboxEntries(id, entries) {
    var ws = getState(id);
    if (!ws) return { active: {}, added: false };
    entries = Array.isArray(entries) ? entries : [];
    var active = {};
    var added = false;
    entries.forEach(function(entry) {
      active[entry.clientMessageId] = entry;
      if (sessionRuntimeHelpers().coveredOutboxClientIds(ws.messages, entries).has(String(entry.clientMessageId))) return;
      var up = upsertUserMessageById(ws, {
        uuid: entry.clientMessageId,
        content: entry.text || '',
        timestamp: entry.createdAt,
        attachments: entry.attachments,
        durableTurnId: entry.durableTurnId,
        insertOrdered: true,
        clientOutboxGhost: true,
      });
      if (up.added) added = true;
    });
    return { active: active, added: added };
  }

  function reconcileOutboxAgainstHistory(id) {
    if (typeof window !== 'undefined' && window.CTM_OUTBOX_TRUTH === false) {
      return { acked: [], archived: [], ghostsRetired: 0 };
    }
    var ws = getState(id);
    var outbox = promptOutbox();
    if (!ws || !outbox || typeof outbox.reconcile !== 'function') {
      return { acked: [], archived: [], ghostsRetired: 0 };
    }
    var durableUuids = sessionRuntimeHelpers().seedDurableTurnIds(ws, outbox.list(id)); // durable-id seed
    (Array.isArray(ws.messages) ? ws.messages : []).forEach(function(message) {
      if (!message || message.role !== 'user' || !message.uuid || message.clientOutboxGhost === true) return;
      // a plain non-ghost user row is not proof of durability by itself — it is
      // also what a pure client-side optimistic append (appendUserMessageToSession's
      // OTHER call site, the one with no server round trip yet) looks like. Counting it
      // here retired the outbox entry / ghost off the client's own say-so, which is
      // circular (the row IS the outbox entry's local echo). Require an actual durable
      // marker: historyRowUuid (this row came from a loaded history page) or
      // durableEcho (this row was upserted from the server's memda-user echo, see
      // handleUser ~:14451 / upsertUserMessageById's durableEcho stamp).
      if (CTM_CONV_TAIL_TRUTH_CLIENT && !message.historyRowUuid && message.durableEcho !== true) return;
      durableUuids.add(String(message.uuid));
    });
    var before = ws.messages.length;
    sessionRuntimeHelpers().pairOptimisticPromptsWithStored(ws, outbox.list(id));
    ws.messages = ws.messages.filter(function(message) {
      return !(message && message.clientOutboxGhost === true
        && (durableUuids.has(String(message.uuid || ''))
          || (message.durableTurnId && durableUuids.has(String(message.durableTurnId))) || sessionRuntimeHelpers().coveredOutboxClientIds(ws.messages, outbox.list(id)).has(String(message.uuid || ''))));
    });
    var result = outbox.reconcile(id, durableUuids);
    var retiredIds = new Set((result.acked || []).concat(result.archived || []));
    if (retiredIds.size) {
      ws.messages = ws.messages.filter(function(message) {
        return !(message && message.clientOutboxGhost === true && retiredIds.has(String(message.uuid || '')));
      });
    }
    var ghostsRetired = before - ws.messages.length;
    ws.messageCount = ws.messages.length;
    if (result.acked.length || result.archived.length || ghostsRetired) {
      send({
        type: 'client-diag', id: id, event: 'prompt-outbox-reconcile',
        details: { acked: result.acked.length, archived: result.archived.length, ghostsRetired: ghostsRetired },
      });
    }
    return { acked: result.acked, archived: result.archived, ghostsRetired: ghostsRetired };
  }

  function renderPromptOutboxEntries(id, entries) {
    var ws = getState(id);
    if (!ws) return false;
    var outbox = promptOutbox();
    var anyOutboxInflight = (Array.isArray(entries) ? entries : []).some(function(e) { return e && e.state === 'inflight'; });
    if (anyOutboxInflight) showComposerRunHint(id, 'Sending…'); else if (!ws.isGenerating) clearComposerRunHint(id);
    var hydrated = hydratePromptOutboxEntries(id, entries);
    var active = hydrated.active;
    if (hydrated.added) {
      // A newly hydrated pending prompt is the user's own send: like appendUserMessageToSession,
      // it always lands at the bottom, even if they had scrolled up to read.
      ws._followLive = true;
      ws._liveUnreadCount = 0;
      rerenderMemdaMessages(id, { forceBottom: true });
      return true;
    }
    var area = document.getElementById('memda-messages-' + id);
    if (!area) return true;
    area.querySelectorAll('.memda-outbox-state, .memda-outbox-actions').forEach(function(node) { node.remove(); });
    Object.keys(active).forEach(function(clientMessageId) {
      var index = ws.messages.findIndex(function(message) { return message && message.uuid === clientMessageId; });
      if (index < 0) return;
      var bubble = area.querySelector('[data-memda-message-index="' + index + '"]');
      var header = bubble && bubble.querySelector('.memda-msg-header');
      if (!header) return;
      var entry = active[clientMessageId];
      // an acked-pending-echo ghost is a durably-delivered prompt waiting only
      // on its own echo to arrive — render it exactly like a normal sent message, with no
      // pending/failed badge or retry affordance.
      if (entry.state === 'acked-pending-echo') return;
      var verifiedFailed = entry.state === 'failed' && entry.verifiedAbsentAt, status = document.createElement('span');
      status.className = 'memda-outbox-state ' + (verifiedFailed ? 'failed' : 'pending');
      status.textContent = verifiedFailed
        ? 'Not sent: ' + (entry.stateReason || 'needs attention')
        : sessionRuntimeHelpers().outboxRowBadge(entry, window.CTMPromptOutboxFactory.OUTBOX_PRESENTATION);
      status.title = entry.stateReason || 'Waiting for durable delivery confirmation';
      header.appendChild(status);
      if (verifiedFailed) {
        var actions = document.createElement('span');
        actions.className = 'memda-outbox-actions';
        var retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'memda-msg-action';
        retry.textContent = 'Retry';
        retry.addEventListener('click', function() {
          if (outbox.retry(id, entry.clientMessageId)) drainPromptOutboxes();
        });
        actions.appendChild(retry);
        var restore = document.createElement('button');
        restore.type = 'button';
        restore.className = 'memda-msg-action';
        restore.textContent = 'Restore';
        restore.addEventListener('click', function() { restoreOutboxPrompt(id, entry); });
        actions.appendChild(restore);
        header.appendChild(actions);
      }
    });
    return true;
  }

  function promptOutboxDrainControls(id, capturedOutbox) {
    return {
      send: function(entry) {
        var live = getState(id);
        if (!live) return { ok: false, error: 'session_closed', retryable: true };
        if (live.isGenerating) {
          return { ok: false, reason: 'session_busy', retryable: true, parkUntilSignal: true };
        }
        return sendOutboundMessageNow(id, entry.text, entry.attachments || [], {
          messageUuid: entry.clientMessageId,
          recordHistory: false,
          appendUser: false,
          outboxRetry: true,
          outboxAttemptMarked: true,
          capturedOutbox: capturedOutbox,
        }, { outboundText: appendAttachmentReferences(entry.text || '', entry.attachments || []) });
      },
    };
  }

  function drainPromptOutboxes() {
    var outbox = promptOutbox();
    if (!outbox) return;
    state.sessions.forEach(function(session, id) {
      if (!session || !session.meta || session.meta.type !== 'memda') return;
      outbox.expireAckDeadlines(id);
      outbox.drain(id, promptOutboxDrainControls(id, outbox));
    });
    if (window.CTMPromptOutboxDrain && typeof window.CTMPromptOutboxDrain.drainAll === 'function') window.CTMPromptOutboxDrain.drainAll(); // other sessions (prompt-outbox-drain.js)
  }

  function handleUser(msg) {
    var id = msg.id;
    var ws = getState(id);
    if (!ws) return;
    // this frame proves the transport is alive — extend, then expire, inflight rows.
    var frameOutbox = promptOutbox();
    if (frameOutbox) { frameOutbox.touchAckDeadline(id); frameOutbox.expireAckDeadlines(id); }
    noteMemdaAppliedEvent(ws, 'user');
    ws._lastAssistantToolCalls = [];
    // A queue dispatch echoes the user message back with the durable message uuid and
    // the queue item id it came from. Mark that item delivered so its "SENDING…"
    // pending bubble is dropped — the real (echoed) bubble now represents it, instead
    // of the two coexisting. upsert-by-uuid also makes a duplicate echo a no-op.
    var queueItemId = msg.queueItemId || msg.queue_item_id || '';
    if (queueItemId) {
      if (!ws._deliveredQueueItemIds) ws._deliveredQueueItemIds = {};
      ws._deliveredQueueItemIds[queueItemId] = true;
      var queueItems = ws.queueState && Array.isArray(ws.queueState.items) ? ws.queueState.items : [];
      queueItems.forEach(function(item) {
        if (String(item && item.id || '') === String(queueItemId)) item.status = 'sent';
      });
      renderQueuePreview(id);
    }
    // this is the server's echo of a user message — the durable ack. It shares
    // identity with the optimistic bubble (memda-session.js comment above
    // appendUserMessageToSession), and is the ONLY appendUserMessageToSession call site
    // (see the other at ~:14052) that represents server confirmation rather than the
    // client's own optimism — mark it so reconcileOutboxAgainstHistory can retire the
    // outbox entry / ghost bubble on real durability, not on the client's own say-so.
    var echoUuid = msg.messageUuid || msg.message_uuid || '';
    var upsertedUser = appendUserMessageToSession(id, msg.content || msg.text || '', msg.attachments || [], msg.timestamp, echoUuid, true);
    // This used to assume the just-upserted row is
    // ws.messages[ws.messages.length - 1] — wrong whenever the echo lands mid-list (a
    // concurrent history page/live push can insert AFTER this row landed). Locate it by
    // uuid instead; appendUserMessageToSession already returns the exact upserted
    // object, so ws.messages.find is a defensive double-check, not the primary source.
    var liveUser;
    if (ctmConvOrderAuthorityClientEnabled()) {
      var wantEchoUuid = String((upsertedUser && upsertedUser.uuid) || echoUuid || '');
      liveUser = (wantEchoUuid && Array.isArray(ws.messages)
        && ws.messages.find(function(m) { return m && String(m.uuid || '') === wantEchoUuid; }))
        || upsertedUser
        || null;
    } else {
      liveUser = Array.isArray(ws.messages) ? ws.messages[ws.messages.length - 1] : null;
    }
    if (liveUser) {
      applyHistoryLifecycleEvent(ensureHistoryLifecycle(id, ws), {
        item: liveUser,
        timelineIdentity: ensureHistoryLifecycle(id, ws).key.timelineIdentity,
        generation: ensureHistoryLifecycle(id, ws).coverage.generation,
      });
    }
    reconcileOutboxAgainstHistory(id);
    updateHeaderStats(id);
  }

  function handleProgress(msg) {
    return _ctmApplySpanMeasure('memda-progress-apply', 0, function () {
    var id = msg.id;
    var ws = getState(id);
    if (!ws) return;
    var ev = msg.event || msg;
    if (ev && ev.type === 'turn_event') {
      var reducer = window.MemdaTurnEventReducer;
      if (reducer && typeof reducer.adoptTurnEvent === 'function') {
        try {
        ws._turnLedgerProjection = reducer.adoptTurnEvent(ws._turnLedgerProjection || null, { event: ev.event, snapshot: ev.snapshot });
        if (ws._turnLedgerProjection.terminal) {
          setMemdaGenerating(id, ws, false);
          var ledgerSession = state.sessions.get(id);
          if (ledgerSession) ledgerSession.needsAttach = true;
        }
        } catch (error) {
          ws._turnLedgerProjection = null;
          ledgerSession = state.sessions.get(id);
          if (ledgerSession) { ledgerSession.needsAttach = true; ledgerSession._memdaHistoryRequested = false; if (memdaSessionIsActive(id)) requestHistory(id, 'turn-ledger-resync', { force: true, noCache: true }); }
        }
      }
      return;
    }
    var messagesArea = document.getElementById('memda-messages-' + id);
    if (!messagesArea) return;
    noteMemdaAppliedEvent(ws, String(ev.type || 'progress'));
    var activityPhase = memdaActivityPhaseForProgressEvent(ev);
    if (activityPhase) announceMemdaActivityPhase(id, ws, activityPhase);
    var eventTimestamp = ev.timestamp || Date.now();
    var wasNearBottom = isNearBottom(messagesArea);
    if (ev && ev.type === 'cancelled') guardMemdaHistoryScrollDuringRender(ws);
    var progressCleanupScope = _memdaRenderBoundsEnabled() ? currentMemdaResponseHost(id) : null;
    cleanupMessageAreaArtifacts(messagesArea, progressCleanupScope ? { scopeEl: progressCleanupScope } : null);

    switch (ev.type) {
      case 'turn_state':
      case 'thinking':
        if (!ws._currentAssistant) {
          ws._currentAssistant = { toolCalls: [] };
        }
        var restoredOpenActivity = latestOpenTurnActivityMessage(ws.messages);
        if (restoredOpenActivity) {
          ws._currentAssistant = hydrateAssistantFromOpenActivity(
            ws._currentAssistant,
            restoredOpenActivity
          );
        }
        var transportReasoning = normalizeReasoningUiState(ev.type === 'turn_state' ? ev.reasoning : null,
          ws._currentAssistant.reasoningState);
        ws._currentAssistant.reasoningState = transportReasoning;
        var incomingTurnState = {
          state: ev.type === 'turn_state' ? (ev.state || 'working') : 'waiting_for_model',
          label: ev.type === 'turn_state' ? (ev.label || 'Working') : 'Waiting for the first model event',
          reasoning: transportReasoning,
          timestamp: eventTimestamp,
        };
        var isFirstEventWait = incomingTurnState.state === 'waiting_for_model'
          || incomingTurnState.label === 'Waiting for the first model event';
        if (!isFirstEventWait || !assistantHasSemanticActivity(ws._currentAssistant)) {
          ws._currentAssistant.turnState = incomingTurnState;
        }
        noteMemdaActivity(ws, ws._currentAssistant.turnState
          ? ws._currentAssistant.turnState.label : '');
        refreshLiveActivity(messagesArea, id, ws);
        removeThinking(messagesArea);
        scrollToBottom(messagesArea, { force: wasNearBottom });
        break;

      case 'reasoning_state':
        if (!ws._currentAssistant) ws._currentAssistant = { toolCalls: [] };
        ws._currentAssistant.reasoningState = reduceReasoningState(ws._currentAssistant.reasoningState, ev);
        appendLiveTurnSegment(ws._currentAssistant, {
          kind: 'reasoning_state',
          text: '',
          timestamp: eventTimestamp,
          availability: ws._currentAssistant.reasoningState.availability,
          visibility: ws._currentAssistant.reasoningState.visibility,
          evidence: ev.evidence || (ev.data && ev.data.evidence) || '',
          messageId: ws._currentAssistant.reasoningState.messageId || '',
          sectionId: ws._currentAssistant.reasoningState.sectionId || '',
        });
        var reasoningPresentation = reasoningStatePresentation(ws._currentAssistant.reasoningState, eventTimestamp);
        if (reasoningPresentation) ws._currentAssistant.turnState = reasoningPresentation;
        noteMemdaActivity(ws);
        removeThinking(messagesArea);
        refreshLiveActivity(messagesArea, id, ws);
        break;

      case 'tool_call':
        // Ensure a current assistant context
        if (!ws._currentAssistant) {
          ws._currentAssistant = { toolCalls: [] };
        }
        var toolCallId = toolEventId(ev);
        var toolCallName = toolEventName(ev);
        settleThinkingActivity(ws._currentAssistant);
        if (toolCallName === 'think') {
          var mergedThinkTool = false;
          for (var thinkIdx = 0; thinkIdx < ws._currentAssistant.toolCalls.length; thinkIdx++) {
            var thinkTc = ws._currentAssistant.toolCalls[thinkIdx];
            if (!thinkTc || (thinkTc.name !== 'think' && thinkTc.tool !== 'think')) continue;
            if (toolCallId) thinkTc.id = toolCallId;
            thinkTc.name = 'think';
            thinkTc.tool = 'think';
            thinkTc.summary = ev.summary || thinkTc.summary || '';
            thinkTc.args = ev.args || ev.input || thinkTc.args || null;
            thinkTc.status = TS ? TS.toLegacyToolStatus(TS.nextStatus('', ev)) : 'working';
            thinkTc.output = '';
            if (!thinkTc.startedAt) thinkTc.startedAt = eventTimestamp;
            noteMemdaActivity(ws, 'thinking');
            noteMemdaContentPart(ws);
            refreshLiveActivity(messagesArea, id, ws);
            mergedThinkTool = true;
            break;
          }
          if (mergedThinkTool) break;
        }
        var toolUpsert = upsertLiveToolCall(ws._currentAssistant.toolCalls, ev, eventTimestamp);
        var tc = toolUpsert.toolCall;
        if (toolUpsert.added || toolUpsert.becameRenderable) {
          appendLiveTurnSegment(ws._currentAssistant, { kind: 'tool', toolCallId: toolCallId || '', timestamp: eventTimestamp });
        }
        var liveAction = liveToolActionState(tc, eventTimestamp);
        if (liveAction) ws._currentAssistant.turnState = liveAction;
        noteMemdaActivity(ws, displayToolName(toolCallName));
        noteMemdaContentPart(ws);
        refreshLiveActivity(messagesArea, id, ws);
        break;

      case 'skill_loaded':
      case 'skill_load_failed':
        if (!ws._currentAssistant) {
          ws._currentAssistant = { toolCalls: [] };
        }
        settleThinkingActivity(ws._currentAssistant);
        var skillInput = ev.input || ev.args || {
          skill_name: ev.skill || 'skill',
          source: ev.source || '',
          prefix: ev.prefix || '',
          agent_type: ev.agentType || ev.agent_type || '',
        };
        var skillTc = normalizeToolCall({
          name: 'skill_loaded',
          tool: 'skill_loaded',
          summary: ev.summary || (ev.type === 'skill_load_failed' ? 'Failed to load skill' : 'Loaded skill'),
          args: skillInput,
          status: ev.type === 'skill_load_failed' ? 'error' : 'done',
          output: ev.error || '',
          startedAt: eventTimestamp,
          completedAt: eventTimestamp,
          timestamp: eventTimestamp,
          duration_ms: 0,
        });
        ws._currentAssistant.toolCalls.push(skillTc);
        appendLiveTurnSegment(ws._currentAssistant, { kind: 'tool', toolCallId: skillTc.id || '', timestamp: eventTimestamp });
        noteMemdaActivity(ws, displayToolName(skillTc.name));
        noteMemdaContentPart(ws);
        refreshLiveActivity(messagesArea, id, ws);
        break;

      case 'tool_result':
      case 'tool_done':
        if (!ws._currentAssistant) {
          ws._currentAssistant = { toolCalls: [] };
        }
        settleThinkingActivity(ws._currentAssistant);
        var resultToolName = toolEventName(ev);
        if (ws._currentAssistant.toolCalls.length) {
          var lastIdx = findToolCallIndexForResult(ws._currentAssistant.toolCalls, ev);
          if (lastIdx < 0) break;
          var lastTc = ws._currentAssistant.toolCalls[lastIdx];
          lastTc.status = TS ? TS.toLegacyToolStatus(TS.nextStatus(lastTc.status, ev)) : (ev.error ? 'error' : 'done');
          lastTc.output = ev.output || ev.result || '';
          _applyStreamClampToToolCall(lastTc);
          lastTc.summary = ev.summary || lastTc.summary || '';
          lastTc.result_summary = ev.result_summary || lastTc.result_summary || '';
          lastTc.duration_ms = typeof ev.duration_ms === 'number' ? ev.duration_ms : lastTc.duration_ms;
          lastTc.completedAt = ev.completedAt || ev.completed_at || eventTimestamp;
          if (lastTc.duration_ms == null && lastTc.startedAt) {
            var toolStart = typeof lastTc.startedAt === 'number' ? lastTc.startedAt : Date.parse(lastTc.startedAt);
            var toolEnd = typeof lastTc.completedAt === 'number' ? lastTc.completedAt : Date.parse(lastTc.completedAt);
            if (Number.isFinite(toolStart) && Number.isFinite(toolEnd) && toolEnd >= toolStart) {
              lastTc.duration_ms = toolEnd - toolStart;
            }
          }
        } else {
          var resultTc = normalizeToolCall({
            id: toolEventId(ev),
            name: resultToolName,
            tool: resultToolName,
            summary: ev.summary || '',
            result_summary: ev.result_summary || '',
            args: ev.args || ev.input,
            status: TS ? TS.toLegacyToolStatus(TS.nextStatus('', ev)) : (ev.error ? 'error' : 'done'),
            output: ev.output || ev.result || ev.error || '',
            duration_ms: ev.duration_ms,
            completedAt: ev.completedAt || ev.completed_at || eventTimestamp,
            timestamp: eventTimestamp,
          });
          _applyStreamClampToToolCall(resultTc);
          ws._currentAssistant.toolCalls.push(resultTc);
        }
        var resultAction = latestLiveToolActionState(ws._currentAssistant.toolCalls, eventTimestamp);
        if (resultAction) ws._currentAssistant.turnState = resultAction;
        else if (ws._currentAssistant.turnState && ws._currentAssistant.turnState.kind === 'action') {
          ws._currentAssistant.turnState = null;
        }
        noteMemdaActivity(ws, displayToolName(resultToolName));
        noteMemdaContentPart(ws);
        refreshLiveActivity(messagesArea, id, ws);
        break;

      case 'text_delta':
      case 'reasoning_delta':
        var liveDeltaText = ev.data && ev.data.text != null ? String(ev.data.text) : String(ev.text || '');
        if (ev.type === 'reasoning_delta' && !liveDeltaText.length && ev.data && ev.data.redacted === true) {
          if (!ws._currentAssistant) ws._currentAssistant = { toolCalls: [] };
          ws._currentAssistant.reasoningState = reduceReasoningState(ws._currentAssistant.reasoningState, {
            type: 'reasoning_state',
            availability: 'enabled',
            visibility: 'redacted',
            effort: ws.selectedReasoningEffort || null,
            source: 'legacy',
            messageId: ev.messageId || ev.data.messageId,
            sectionId: ev.sectionId || ev.data.sectionId,
          });
          ws._currentAssistant.turnState = reasoningStatePresentation(ws._currentAssistant.reasoningState, eventTimestamp);
          appendLiveTurnSegment(ws._currentAssistant, {
            kind: 'reasoning_state',
            text: '',
            timestamp: eventTimestamp,
            availability: 'enabled',
            visibility: 'redacted',
            evidence: 'provider_block',
            messageId: ws._currentAssistant.reasoningState.messageId || '',
            sectionId: ws._currentAssistant.reasoningState.sectionId || '',
          });
          removeThinking(messagesArea);
          refreshLiveActivity(messagesArea, id, ws);
          break;
        }
        if (!liveDeltaText.length) break;
        if (!ws._currentAssistant) ws._currentAssistant = { toolCalls: [] };
        if (ev.type === 'reasoning_delta') {
          ws._currentAssistant.reasoningState = reduceReasoningState(ws._currentAssistant.reasoningState, ev);
          ws._currentAssistant.turnState = null;
        }
        settleThinkingActivity(ws._currentAssistant);
        var liveSegment = {
          kind: ev.type === 'reasoning_delta' ? 'reasoning' : 'narration',
          text: liveDeltaText,
          timestamp: Date.now(),
          messageId: (ev.data && ev.data.messageId) || ev.messageId || '',
          sectionId: (ev.data && ev.data.sectionId) || ev.sectionId || '',
          visibility: ev.type === 'reasoning_delta'
            ? ws._currentAssistant.reasoningState.visibility
            : undefined,
        };
        if (ev.type === 'text_delta' && window.CTM_MEMDA_LIVE_NARRATION_BUBBLE !== false) {
          appendLiveNarrationDelta(ws._currentAssistant, liveSegment);
          refreshLiveNarration(messagesArea, id, ws);
        } else {
          appendLiveTurnSegment(ws._currentAssistant, liveSegment);
          refreshLiveActivity(messagesArea, id, ws);
        }
        noteMemdaActivity(ws);
        noteMemdaContentPart(ws);
        break;

      case 'model_selected':
        if (ws._currentAssistant) {
          ws._currentAssistant.model = ev.model || ev.model_id;
        }
        break;

      case 'coding_summary':
        // Deterministic actionable summary (status · changed files · preview URLs)
        // composed server-side. Stashed on the current assistant so handleResponse
        // can stamp it onto the settled message, where renderMessage pins it on top.
        if (!ws._currentAssistant) ws._currentAssistant = { toolCalls: [] };
        ws._currentAssistant.codingSummary = {
          status: ev.status || '',
          reason: ev.reason || '',
          verified: !!ev.verified,
          cwd: ev.cwd || '',
          changedFiles: Array.isArray(ev.changedFiles) ? ev.changedFiles : [],
          previewUrls: Array.isArray(ev.previewUrls) ? ev.previewUrls : [],
          activity: ev.activity && typeof ev.activity === 'object' ? ev.activity : null,
          externalActions: Array.isArray(ev.externalActions) ? ev.externalActions : [],
        };
        noteMemdaContentPart(ws);
        break;

      case 'usage':
        // Live token/cost snapshot from the coding agent (per turn). Drives the
        // WORK-bar usage line + the session model-chip token badge.
        if (ev.usage) {
          ws.usage = ev.usage;
          renderWorkBar(id);
          applyUsageToModelBadge(id, ev.usage);
        }
        break;

      // retry live state: the server emits this
      // while the turn is still open and will retry the provider — never a
      // transcript error (Codex will_retry rule). Rendered amber in the WORK
      // bar (retryLivenessLine); cleared the moment any further activity or
      // terminal event arrives (noteMemdaActivity / setMemdaGenerating).
      case 'retry':
        var retryDetail = ev.detail || {};
        var retryAt = Date.now();
        ws._retryState = {
          message: ev.message || '',
          attempt: retryDetail.attempt || ev.attempt || 0,
          stepMax: retryDetail.stepMax || 0,
          runRetries: retryDetail.runRetries || 0,
          runMax: retryDetail.runMax || 0,
          delayMs: retryDetail.delayMs || 0,
          deadlineMs: retryDetail.deadlineMs || 0,
          channel: retryDetail.channel || ev.channel || '',
          at: retryAt,
          nextAttemptAt: retryDetail.delayMs > 0 ? retryAt + Number(retryDetail.delayMs) : 0
        };
        ws._slowProvider = null;
        renderWorkBar(id);
        break;

      case 'slow_provider':
        ws._slowProvider = {
          message: ev.message || '',
          detail: ev.detail || ev.data || {},
          at: Date.now()
        };
        renderWorkBar(id);
        break;

      case 'provider_attempt_error':
        if (!ws._currentAssistant) ws._currentAssistant = { toolCalls: [] };
        if (!Array.isArray(ws._currentAssistant.providerAttempts)) ws._currentAssistant.providerAttempts = [];
        var providerAttemptData = ev.data && typeof ev.data === 'object' ? ev.data : ev;
        ws._currentAssistant.providerAttempts.push({
          attempt: providerAttemptData.attempt || ws._currentAssistant.providerAttempts.length + 1,
          message: providerAttemptData.message || providerAttemptData.error || 'Provider attempt failed',
          rawError: providerAttemptData.rawError || '',
          providerError: providerAttemptData.providerError || null,
          messageId: providerAttemptData.messageId || '',
          turnId: providerAttemptData.turnId || '',
          timestamp: ev.timestamp || Date.now()
        });
        ws._lastActivityAt = Date.now();
        ws._lastActivityLabel = 'provider attempt failed';
        refreshLiveActivity(messagesArea, id, ws);
        renderWorkBar(id);
        break;

      case 'stream_open':
        noteMemdaActivity(ws, 'provider connected');
        renderWorkBar(id);
        break;

      case 'stream_ping':
        noteMemdaActivity(ws, 'provider heartbeat');
        renderWorkBar(id);
        break;

      case 'tool_input_delta':
        noteMemdaActivity(ws, 'receiving tool input');
        noteMemdaContentPart(ws);
        renderWorkBar(id);
        break;

      case 'finish':
        noteMemdaActivity(ws, 'provider response complete');
        renderWorkBar(id);
        break;

      case 'cancelled':
        // Defensive: a server that attaches the terminal record onto
        // the existing 'cancelled' part (rather than a separate turn_terminal
        // part below) still gets the rich card instead of the legacy copy.
        var cancelledTerminal = ev.terminal || (ev.data && typeof ev.data === 'object' ? ev.data.terminal : null) || null;
        var appendedStoppedActivity = appendStoppedTurnActivity(ws, 'cancelled', '', ev.timestamp || Date.now(), cancelledTerminal, id);
        removeThinking(messagesArea);
        removeLiveProgressCards(messagesArea);
        ws._currentAssistant = null;
        setMemdaGenerating(id, ws, false);
        if (appendedStoppedActivity) rerenderMemdaMessages(id, { wasNearBottom: wasNearBottom });
        else releaseMemdaHistoryScrollGuard(ws);
        updateSendButton(id, false);
        updateHeaderStats(id);
        renderQueuePreview(id);
        notifyMemdaTerminalIfEligible(id, ws, cancelledTerminal || { stopReason: 'cancelled' });
        focusInput(id);
        break;

      // durable terminal-state part: a truthful,
      // one-per-run record — {status,reason,source,message,providerError,
      // retryAttempt,lastActivityAt,detectedBy,turnId}. Arrives on the same
      // progress channel as the other memda parts, alongside (not instead
      // of) 'cancelled'/'error' above.
      case 'turn_terminal':
        var terminalPart = (ev.data && typeof ev.data === 'object') ? ev.data : ev;
        var terminalPartStatus = String((terminalPart && terminalPart.status) || '').trim();
        if (terminalPartStatus === 'completed' || !terminalPartStatus) {
          setMemdaGenerating(id, ws, false);
          updateSendButton(id, false);
          renderQueuePreview(id);
          updateHeaderStats(id);
          break;
        }
        var terminalPartReason = (terminalPartStatus === 'failed' || terminalPartStatus === 'interrupted_infra') ? 'error' : 'cancelled';
        var appendedTerminalActivity = appendStoppedTurnActivity(
          ws,
          terminalPartReason,
          (terminalPart && terminalPart.message) || '',
          (terminalPart && terminalPart.lastActivityAt) || ev.timestamp || Date.now(),
          terminalPart,
          id
        );
        if (!appendedTerminalActivity && ws) {
          // The legacy 'cancelled'/'error' event usually lands first, appends
          // the card, and nulls _currentAssistant — upgrade that card in place
          // so the live view gets the rich record without waiting for a reload.
          var upgraded = lastTerminalActivityMessage(ws);
          if (upgraded && upgraded.metadata && !upgraded.metadata.terminal) {
            upgraded.metadata.terminal = terminalPart;
            appendedTerminalActivity = true;
          }
        }
        removeThinking(messagesArea);
        removeLiveProgressCards(messagesArea);
        ws._currentAssistant = null;
        setMemdaGenerating(id, ws, false);
        if (appendedTerminalActivity) rerenderMemdaMessages(id, { wasNearBottom: wasNearBottom });
        else releaseMemdaHistoryScrollGuard(ws);
        updateSendButton(id, false);
        updateHeaderStats(id);
        renderQueuePreview(id);
        notifyMemdaTerminalIfEligible(id, ws, terminalPart);
        focusInput(id);
        break;

      case 'permission_degraded':
        if (ws._currentAssistant && ws._currentAssistant.toolCalls && ws._currentAssistant.toolCalls.length) {
          var degradedIdx = findToolCallIndexForResult(ws._currentAssistant.toolCalls, ev);
          if (degradedIdx >= 0) {
            var degradedTc = ws._currentAssistant.toolCalls[degradedIdx];
            degradedTc.reason = ev.reason || 'Permission policy verification is degraded';
            degradedTc.summary = 'Policy check delayed — manual approval may be required';
            refreshLiveActivity(messagesArea, id, ws);
          }
        }
        break;

      case 'permission_request':
        removeThinking(messagesArea);
        ws._executionPhase = ev.executionPhase || ev.execution_phase || 'awaiting_permission';
        ws._executionClock = ev.clock || ws._executionClock || null;
        if (ev.permId) permissionOutcomeOverlay().forget(ws, String(ev.permId));
        // drop only permission state whose card is already gone from the
        // DOM (pure garbage). A concurrent, still-live ask is NEVER expired on
        // the guess that a newer ask supersedes it — see the function comment.
        if (ev.permId) evictOrphanedPermissionStateForSession(id, ev.permId);
        if ((!ev.permId || !messagesArea.querySelector('#memda-perm-' + ev.permId))
            && !permissionManagedInWorkBar(id, ev.permId)) {
          var permCard = renderPermissionCard(id, ev);
          (currentMemdaResponseHost(id) || messagesArea).appendChild(permCard);
          scrollToBottom(messagesArea, { force: wasNearBottom });
        }
        // Reflect the block on the matching live tool card too (awaiting_permission)
        // so the activity panel agrees with the WORK bar — not a generic "working".
        if (ws._currentAssistant && ws._currentAssistant.toolCalls && ws._currentAssistant.toolCalls.length) {
          var reqIdx = findToolCallIndexForResult(ws._currentAssistant.toolCalls, ev);
          if (reqIdx >= 0) {
            var reqTc = ws._currentAssistant.toolCalls[reqIdx];
            reqTc.status = TS ? TS.toLegacyToolStatus(TS.nextStatus(reqTc.status, ev)) : 'awaiting_permission';
            reqTc.permId = ev.permId || reqTc.permId;
            refreshLiveActivity(messagesArea, id, ws);
          }
        }
        break;

      case 'permission_resolved':
        ws._executionPhase = '';
        ws._executionClock = ev.clock || null;
        if (ev.permId) {
          invalidatePermissionSurfaces(id, ev.permId, 'resolved', '', { decision: ev.decision || 'allow' });
        }
        // Return the live tool card from awaiting back to running (allow) / error (deny).
        if (ws._currentAssistant && ws._currentAssistant.toolCalls && ws._currentAssistant.toolCalls.length) {
          var resIdx = findToolCallIndexForResult(ws._currentAssistant.toolCalls, ev);
          if (resIdx >= 0) {
            var resTc = ws._currentAssistant.toolCalls[resIdx];
            resTc.status = TS ? TS.toLegacyToolStatus(TS.nextStatus(resTc.status, ev)) : (String(ev.decision).toLowerCase() === 'allow' ? 'working' : 'error');
            refreshLiveActivity(messagesArea, id, ws);
          }
        }
        break;

      default:
        recordUnknownProgressEvent(ws, ev);
        break;
    }
    rememberAssistantToolLedger(ws);
    });
  }

  // ---------- handleResponse ----------
  function handleResponse(msg) {
    var id = msg.id;
    var ws = getState(id);
    if (!ws) return;
    // A successful response is a successful terminal for this session.
    ws._terminalFailureNotice = null;
    var messagesArea = document.getElementById('memda-messages-' + id);
    noteMemdaAppliedEvent(ws, 'response');
    if (!messagesArea) {
      setMemdaGenerating(id, ws, false);
      requestHistory(id, 'response-without-mounted-view', { force: true });
      return;
    }

    // Capture before removing the thinking/progress cards: a turn finishing
    // (running→idle) must not yank the view to the bottom while the user has
    // scrolled up to read earlier content.
    var wasNearBottom = isNearBottom(messagesArea);
    if (!wasNearBottom) ws._followLive = false;
    noteUnseenLiveActivity(ws);
    guardMemdaHistoryScrollDuringRender(ws);

    removeThinking(messagesArea);

    // Remove inline progress tool cards — they'll be re-rendered as part of the message
    removeLiveProgressCards(messagesArea);

    var currentAssistant = ws._currentAssistant;
    var responseTimestamp = msg.timestamp || Date.now();
    var currentToolCalls = currentAssistant && Array.isArray(currentAssistant.toolCalls) ? currentAssistant.toolCalls : [];
    var messageToolCalls = Array.isArray(msg.toolCalls) ? cloneJsonSafe(msg.toolCalls, []) : [];
    var rememberedToolCalls = Array.isArray(ws._lastAssistantToolCalls) ? cloneJsonSafe(ws._lastAssistantToolCalls, []) : [];
    var fallbackToolCalls = messageToolCalls.length ? messageToolCalls : rememberedToolCalls;
    var currentRenderableCount = renderableToolCalls(currentToolCalls).length;
    var responseToolCalls = currentToolCalls;
    if (fallbackToolCalls.length
      && (!currentRenderableCount
        || (!hasSpecificRenderableToolCall(currentToolCalls) && hasSpecificRenderableToolCall(fallbackToolCalls)))) {
      responseToolCalls = fallbackToolCalls;
    }
    var responseAssistantState = (currentAssistant || responseToolCalls.length) ? {
      toolCalls: responseToolCalls,
      model: msg.model || (currentAssistant && currentAssistant.model) || '',
      codingSummary: (currentAssistant && currentAssistant.codingSummary) || msg.codingSummary || null,
      segments: currentAssistant && currentAssistant.segments,
      providerAttempts: currentAssistant && currentAssistant.providerAttempts,
      turnState: currentAssistant && currentAssistant.turnState,
      reasoningState: currentAssistant && currentAssistant.reasoningState,
    } : null;
    var completedActivity = completedLiveActivityMessage(
      responseAssistantState,
      responseTimestamp,
      latestUserMessageUuid(ws)
    );
    var assistantMsg = {
      role: 'assistant',
      content: msg.content || msg.text || '',
      model: msg.model || (responseAssistantState && responseAssistantState.model) || '',
      latency_ms: msg.latencyMs || msg.latency_ms || 0,
      timestamp: responseTimestamp,
      toolCalls: responseToolCalls,
      codingSummary: responseAssistantState ? responseAssistantState.codingSummary : null
    };
    // Stamp the durable uuid so the live bubble shares the jsonl record's identity:
    // a reload dedups by id, and once the settled assistant carries a uuid every
    // message in the active path has one, so the durable-tree pager can engage.
    var assistantUuid = msg.messageUuid || msg.message_uuid || '';
    if (assistantUuid) assistantMsg.uuid = assistantUuid;
    if (completedActivity) assistantMsg.metadata = { activityLogged: true };
    // copy-through: server-stamped identity/order from the frame onto the live rows.
    adoptServerOrderStamp(assistantMsg, msg);
    if (completedActivity) adoptServerOrderStamp(completedActivity, msg);
    if (sessionRuntimeHelpers().stampOpenTurnFallback(assistantMsg, ws._openTurnPromptUuid)) memdaLiveResponseWithoutTurnId++;
    if (completedActivity && sessionRuntimeHelpers().stampOpenTurnFallback(completedActivity, ws._openTurnPromptUuid)) memdaLiveResponseWithoutTurnId++;
    rememberReasoningParityExpectation(ws, completedActivity, assistantUuid);

    // live WS-origin rows enter
    // through the funnel's single live insertion point (tail append + live stamp).
    if (completedActivity) {
      applyTranscriptMutation(ws, { kind: 'live-append', message: completedActivity });
    }
    applyTranscriptMutation(ws, { kind: 'live-append', message: assistantMsg });
    if (msg.actionAudit && String(msg.actionAudit.content || '').trim()) {
      var actionAuditMsg = {
        role: 'system',
        content: String(msg.actionAudit.content || ''),
        timestamp: msg.actionAudit.timestamp || responseTimestamp,
        metadata: {
          source: 'external-action-audit',
          externalActionLedger: cloneJsonSafe(msg.actionAudit.ledger || { actions: [] }, { actions: [] })
        }
      };
      if (msg.actionAudit.messageUuid) actionAuditMsg.uuid = msg.actionAudit.messageUuid;
      // copy-through: the nested actionAudit frame carries its own server stamp.
      adoptServerOrderStamp(actionAuditMsg, msg.actionAudit.orderKey ? msg.actionAudit : msg);
      // funnel live insertion.
      applyTranscriptMutation(ws, { kind: 'live-append', message: actionAuditMsg });
    }
    var liveHistory = ensureHistoryLifecycle(id, ws);
    if (completedActivity) {
      applyHistoryLifecycleEvent(liveHistory, {
        item: completedActivity,
        timelineIdentity: liveHistory.key.timelineIdentity,
        generation: liveHistory.coverage.generation,
      });
    }
    applyHistoryLifecycleEvent(liveHistory, {
      item: assistantMsg,
      timelineIdentity: liveHistory.key.timelineIdentity,
      generation: liveHistory.coverage.generation,
    });
    if (msg.actionAudit && String(msg.actionAudit.content || '').trim()) {
      applyHistoryLifecycleEvent(liveHistory, {
        item: ws.messages[ws.messages.length - 1],
        timelineIdentity: liveHistory.key.timelineIdentity,
        generation: liveHistory.coverage.generation,
      });
    }
    ws.messageCount = ws.messages.length;
    ws._durableHistoryWatermark = Math.max(
      Number(ws._durableHistoryWatermark || 0) || 0,
      durableCount(ws.messages, null)
    );
    if (msg.cost) ws.totalCost += msg.cost;
    if (msg.tokens) {
      ws.totalTokens += (msg.tokens.input || 0) + (msg.tokens.output || 0);
    }
    if (msg.usage) { ws.usage = msg.usage; applyUsageToModelBadge(id, msg.usage); }
    ws._currentAssistant = null;
    setMemdaGenerating(id, ws, false);
    var responseOutbox = promptOutbox();
    if (responseOutbox && typeof responseOutbox.releasePark === 'function') {
      responseOutbox.releasePark(id, promptOutboxDrainControls(id));
    }
    if (String(assistantMsg.content || '').trim()) announceMemdaActivityPhase(id, ws, 'answer');
    announceMemdaActivityPhase(id, ws, 'completed');
    recordLiveRoleDelivery(ws, 'assistant');

    if (restartVisibleMessageRenderIfBusy(id, ws)) {
      updateSendButton(id, false);
      updateHeaderStats(id);
      releaseMemdaHistoryScrollGuard(ws);
      return;
    }

    if (hasBranchSnapshot(ws)) saveMemdaBranchSnapshot(id);
    rerenderMemdaMessages(id, { wasNearBottom: wasNearBottom });
    updateSendButton(id, false);
    updateHeaderStats(id);
    focusInput(id);
  }

  // ---------- handleHistory ----------
  // Normalize one server history message into the client render shape (shared by the initial
  // windowed load and the lazy-loaded older pages).
  function normalizeHistoryMessage(m) {
    var normalized = {
      id: m.id || m.message_id || m.messageId || '',
      role: m.role,
      content: m.content || m.text || '',
      model: m.model_id || m.model || '',
      latency_ms: m.latency_ms || 0,
      timestamp: m.created_at || m.timestamp || 0,
      toolCalls: m.toolCalls || [],
      attachments: Array.isArray(m.attachments) ? m.attachments : []
    };
    if (m.codingSummary) normalized.codingSummary = m.codingSummary;
    if (m.liveActivity) normalized.liveActivity = true;
    if (m.agentLabel) normalized.agentLabel = m.agentLabel;
    if (m.metadata) normalized.metadata = cloneJsonSafe(m.metadata, m.metadata);
    if (m.runtimeDiagnostic) normalized.runtimeDiagnostic = cloneJsonSafe(m.runtimeDiagnostic, m.runtimeDiagnostic);
    if (m.kind) normalized.kind = String(m.kind);
    // normalize incoming uuid field names to `uuid` at the history-page ingestion
    // boundary so upsertUserMessageById's exact-`===` match (and historyMessageIdentity)
    // land on the SAME client-minted umsg-<uuid4> the optimistic bubble used, even when
    // a given server row carries it under messageUuid/message_uuid instead of uuid.
    var incomingUuid = CTM_CONV_TAIL_TRUTH_CLIENT
      ? (m.uuid || m.messageUuid || m.message_uuid || '')
      : m.uuid;
    if (incomingUuid) normalized.uuid = incomingUuid;
    if (m.historyRowUuid) normalized.historyRowUuid = String(m.historyRowUuid);
    if (m.parentUuid != null) normalized.parentUuid = m.parentUuid;
    if (Object.prototype.hasOwnProperty.call(m, 'displayParentUuid')) {
      normalized.displayParentUuid = m.displayParentUuid;
    }
    if (Number.isFinite(Number(m.historyIndex))) normalized.historyIndex = Number(m.historyIndex);
    if (m.orderKey != null || m.order_key != null) {
      normalized.orderKey = String(m.orderKey != null ? m.orderKey : m.order_key);
    }
    if (Number.isFinite(Number(m.messageIndex != null ? m.messageIndex : m.message_index))) {
      normalized.messageIndex = Number(m.messageIndex != null ? m.messageIndex : m.message_index);
    }
    return normalized;
  }

  function historyMessageIdentity(message) {
    if (!message || typeof message !== 'object') return '';
    // The server-stamped identity of this prompt's stored row beats the client-minted uuid.
    if (message.durableTurnId) return String(message.durableTurnId).trim();
    if (!CTM_CONV_TAIL_TRUTH_CLIENT) {
      return String(
        message.historyRowUuid
        || message.uuid
        || message.message_uuid
        || message.messageId
        || ''
      ).trim();
    }
    // mirror historyLifecycleItemId's precedence (~:2229-2232) — the provider
    // uuid is the semantic message identity shared by the live event and its database
    // projection; historyRowUuid identifies a transport row and is only the fallback
    // for records without a provider identity. An optimistic client row (umsg-<uuid4>
    // on msg.uuid, no historyRowUuid yet) and its later durable history-page twin (same
    // uuid, now carrying historyRowUuid too) must resolve to the SAME identity, which
    // requires uuid to win over historyRowUuid, not lose to it.
    return String(
      message.uuid
      || message.messageUuid
      || message.message_uuid
      || message.historyRowUuid
      || message.messageId
      || ''
    ).trim();
  }

  function historyMessageOrderValue(message, fallback) {
    if (!message || typeof message !== 'object') return { kind: 3, value: fallback };
    var orderKey = String(message.orderKey || message.order_key || '');
    if (orderKey) return { kind: 0, value: orderKey };
    var historyIndex = Number(message.historyIndex);
    if (Number.isFinite(historyIndex)) return { kind: 1, value: historyIndex };
    var messageIndex = Number(message.messageIndex != null ? message.messageIndex : message.message_index);
    if (Number.isFinite(messageIndex)) return { kind: 2, value: messageIndex };
    return { kind: 3, value: fallback };
  }

  function mergeHistoryRowsByIdentity(existing, incoming) {
    return sessionRuntimeHelpers().mergeHistoryRowsByIdentity(existing, incoming, {
      tailTruth: CTM_CONV_TAIL_TRUTH_CLIENT,
      historyMessageIdentity: historyMessageIdentity,
      historyMessageOrderValue: historyMessageOrderValue,
    });
  }

  function mergeLoadedHistoryRange(ranges, start, end) {
    var next = (Array.isArray(ranges) ? ranges : []).map(function(range) {
      return [Math.max(0, Number(range && range[0]) || 0), Math.max(0, Number(range && range[1]) || 0)];
    }).filter(function(range) { return range[1] > range[0]; });
    var normalizedStart = Math.max(0, Number(start) || 0);
    var normalizedEnd = Math.max(normalizedStart, Number(end) || 0);
    if (normalizedEnd > normalizedStart) next.push([normalizedStart, normalizedEnd]);
    next.sort(function(a, b) { return a[0] - b[0] || a[1] - b[1]; });
    var out = [];
    next.forEach(function(range) {
      var previous = out[out.length - 1];
      if (!previous || range[0] > previous[1]) out.push(range.slice());
      else previous[1] = Math.max(previous[1], range[1]);
    });
    return out;
  }

  function historyRangePresentation(ranges) {
    var normalized = mergeLoadedHistoryRange(ranges, 0, 0);
    var recentRange = normalized.length ? normalized[normalized.length - 1].slice() : [];
    return {
      hasGap: normalized.length > 1,
      olderRanges: normalized.slice(0, -1).map(function(range) { return range.slice(); }),
      recentRange: recentRange,
      recentLabel: 'Recent activity',
    };
  }

  function currentLoadedHistoryDepth(ws) {
    if (!ws) return 0;
    if (Array.isArray(ws._histLoadedRanges) && ws._histLoadedRanges.length) {
      return ws._histLoadedRanges.reduce(function(total, range) {
        return total + Math.max(0, Number(range[1]) - Number(range[0]));
      }, 0);
    }
    return Array.isArray(ws._durableHistoryRows) ? ws._durableHistoryRows.length : 0;
  }

  function syncOldestLoadedHistoryOffset(ws) {
    if (!ws) return 0;
    var total = Math.max(0, Number(ws._histTotal) || 0);
    var ranges = Array.isArray(ws._histLoadedRanges) ? ws._histLoadedRanges : [];
    var earliestStart = ranges.length ? Math.max(0, Number(ranges[0][0]) || 0) : total;
    ws._histOldestOffset = Math.max(0, total - earliestStart);
    return ws._histOldestOffset;
  }

  function advanceHistoryReconciliation(id, ws) {
    if (!ws || !ws._historyReconcileDepth) return;
    if (ws._histHasOlder) requestOlderHistory(id);
    else ws._historyReconcileDepth = 0;
  }

  function historyWindowBounds(msg, total, rowCount, fallbackBounds) {
    var boundedTotal = Math.max(0, Number(total) || 0);
    var count = Math.max(0, Number(rowCount) || 0);
    var fallbackStart = Number(fallbackBounds && fallbackBounds.start);
    var fallbackEnd = Number(fallbackBounds && fallbackBounds.end);
    var start = Number.isFinite(Number(msg && msg.windowStart))
      ? Math.max(0, Number(msg.windowStart))
      : (Number.isFinite(fallbackStart)
        ? Math.max(0, fallbackStart)
        : Math.max(0, boundedTotal - Math.max(0, Number(msg && msg.offset) || 0) - count));
    var end = Number.isFinite(Number(msg && msg.windowEnd))
      ? Math.max(start, Number(msg.windowEnd))
      : (Number.isFinite(fallbackEnd)
        ? Math.max(start, fallbackEnd)
        : Math.min(boundedTotal || start + count, start + count));
    return { start: start, end: end };
  }

  function applyHistoryProjectionMetadata(ws, msg) {
    if (!ws || !msg) return;
    var projection = msg.projection && typeof msg.projection === 'object' ? msg.projection : null;
    if (!projection) return;
    ws._historyProjectionValid = projection.valid !== false;
    ws._historyProjectionRevalidating = projection.revalidating === true;
    ws._historyProjectionStaleReason = String(projection.staleReason || '');
    ws._historyProjectionEpoch = Math.max(0, Number(projection.epoch) || 0);
    ws._historyOrderingEpoch = Math.max(0, Number(projection.orderingEpoch) || 0);
    ws._historyProjectionStatus = String(projection.status || '');
    ws._historyProjectionError = String(projection.error || '');
    ws._historyProjectionDiagnostics = projection.diagnostics || null;
    var verdict = [
      ws._historyProjectionEpoch,
      ws._historyProjectionStatus,
      ws._historyProjectionError,
    ].join(':');
    if (ws._historyProjectionRevalidating) {
      ws._historyReprojectPending = false;
      setHistoryRepairState(ws, 'rebuilding', 'Refreshing view…');
      return;
    }
    if (ws._historyProjectionValid) {
      ws._historyInvalidVerdictCount = 0;
      ws._historyReprojectPending = false;
      ws._lastHistoryProjectionVerdict = '';
      setHistoryRepairState(ws, '', '');
      return;
    }
    if (ws._lastHistoryProjectionVerdict !== verdict) {
      ws._lastHistoryProjectionVerdict = verdict;
      ws._historyInvalidVerdictCount = Number(ws._historyInvalidVerdictCount || 0) + 1;
    }
    ws._historyReprojectPending = false;
  }

  // A newest-page refresh is authoritative for the tail, not for older pages
  // the user already loaded. Preserve the proven prefix only when the incoming
  // page overlaps the existing suffix by durable identity in the same order.
  // No overlap means continuity is unproven, so the caller safely re-primes
  // from the delivered page instead of inventing a gap.
  function mergeNewestHistoryPage(existing, incoming) {
    if (!Array.isArray(existing) || !existing.length
      || !Array.isArray(incoming) || !incoming.length) return null;
    if (incoming.some(function(message) { return !historyMessageIdentity(message); })) return null;
    return mergeHistoryRowsByIdentity(existing, incoming);
  }

  function mergeRecentHistoryDuringImport(existing, incoming, options) {
    options = options || {};
    var importProgress = options.importProgress;
    var importIncomplete = !!(importProgress && importProgress.state
      && importProgress.state !== 'active');
    if (!importIncomplete || options.sameOrdering === false
        || !Array.isArray(existing) || !existing.length) return incoming;
    return mergeHistoryRowsByIdentity(existing, incoming);
  }

  function normalizePromptEntries(raw) {
    if (!Array.isArray(raw)) return null;
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      var entry = raw[i] || {};
      var historyIndex = Number(entry.historyIndex);
      out.push({
        historyIndex: Number.isFinite(historyIndex) ? historyIndex : null,
        historyRowUuid: String(entry.historyRowUuid || entry.messageUuid || entry.message_uuid || ''),
        content: entry.content || entry.text || '',
        timestamp: entry.timestamp || entry.created_at || entry.createdAt || 0
      });
    }
    return out;
  }

  function applyHistoryPromptEntries(ws, msg) {
    if (!ws || !msg) return;
    var entries = normalizePromptEntries(msg.promptEntries);
    if (entries) ws.promptEntries = entries;
    if (Number.isFinite(Number(msg.promptCount))) ws.promptCount = Number(msg.promptCount);
    else if (entries) ws.promptCount = entries.length;
  }

  function appendHistoryPromptEntries(ws, msg) {
    var incoming = normalizePromptEntries(msg && msg.promptEntries);
    if (!ws || !incoming || !incoming.length) return;
    var current = Array.isArray(ws.promptEntries) ? ws.promptEntries.slice() : [];
    var byIndex = Object.create(null);
    current.forEach(function(entry) {
      if (entry && entry.historyIndex != null) byIndex[String(entry.historyIndex)] = true;
    });
    incoming.forEach(function(entry) {
      var key = entry && entry.historyIndex != null ? String(entry.historyIndex) : '';
      if (key && byIndex[key]) return;
      if (key) byIndex[key] = true;
      current.push(entry);
    });
    current.sort(function(a, b) { return Number(a.historyIndex || 0) - Number(b.historyIndex || 0); });
    ws.promptEntries = current;
    ws.promptCount = current.length;
  }

  // (CTM_CONV_TAIL_TRUTH_CLIENT): the server told us this append page is stale relative to
  // the client's cursor (cursorStale) or explicitly said the durable total is ahead of what the
  // client has ever seen while delivering zero rows (serverAhead) — e.g. after a backend restart
  // rebuilds the projection and the client's watermark row no longer resolves. Escalate with ONE
  // watermark-free full refetch, bounded per (generation) or per 30s window with no generation, so
  // a still-broken projection can't loop. A second stale/empty append inside the same bound settles
  // for the existing stale-content notice/retry affordance instead of retrying again.
  var HISTORY_APPEND_STALE_LATCH_MS = 30000;
  function handleHistoryAppendStale(id, ws, msg, kind) {
    var epoch = Math.max(0, Number(msg.projection && msg.projection.orderingEpoch) || 0)
      || Math.max(0, Number(msg.projection && msg.projection.epoch) || 0);
    var now = Date.now();
    var latch = ws._historyAppendStaleLatch;
    var sameWindow = !!latch && (epoch > 0
      ? latch.epoch === epoch
      : (now - Number(latch.at || 0)) < HISTORY_APPEND_STALE_LATCH_MS);
    if (sameWindow) {
      markHistoryTailStale(id, ws, 'history-tail-stale');
      return;
    }
    ws._historyAppendStaleLatch = { epoch: epoch, at: now };
    requestHistory(id, 'history-append-stale:' + kind, { force: true, watermark: false, noCache: true });
  }

  // Sets the same "Conversation history may be incomplete." notice + Retry affordance the rest of
  // the history lifecycle already uses (see _renderHistoryContentStatus / deriveHistoryPresentation)
  // instead of inventing a new banner. `reason` is carried only for debug/telemetry (history.lastError.code).
  function markHistoryTailStale(id, ws, reason) {
    var history = ensureHistoryLifecycle(id, ws);
    history.lastError = { code: String(reason || 'history-tail-stale'), recoverable: true };
    history.freshness = { state: 'stale', observedAt: Date.now() };
    refreshHistoryPresentation(id);
  }

  // (CTM_CONV_TAIL_TRUTH_CLIENT): the three durable-floor sibling guards below reject a page
  // that regressed below the client's monotonic watermark and settle straight to 'loaded' with no
  // retry — correct for a stray stale refetch, but permanent for a legitimate post-restart smaller
  // page while re-projection is still catching up. Give the floor guard a bounded, watermark-free
  // retry (1500ms, then 4500ms; 3 attempts max per generation) before handing the user the existing
  // stale-content notice/retry affordance. Watermark monotonicity itself is untouched — only the
  // guard's silence is fixed.
  var HISTORY_FLOOR_RETRY_DELAYS_MS = [1500, 4500];
  function historyFloorGeneration(ws) {
    return Math.max(0, Number(ws._historyOrderingEpoch) || 0)
      || Math.max(0, Number(ws._historyProjectionEpoch) || 0);
  }
  function scheduleHistoryFloorRetry(id, ws, guardReason) {
    var generation = historyFloorGeneration(ws);
    if (ws._historyFloorRetryGeneration !== generation) {
      ws._historyFloorRetryGeneration = generation;
      ws._historyFloorRetryCount = 0;
    }
    ws._historyFloorRetryCount = Number(ws._historyFloorRetryCount || 0) + 1;
    var attempt = ws._historyFloorRetryCount;
    if (typeof console !== 'undefined' && console.debug) {
      console.debug('[memda-history] floor guard rejected page (' + guardReason + '), attempt ' + attempt);
    }
    if (ws._historyFloorRetryTimer) {
      clearTimeout(ws._historyFloorRetryTimer);
      ws._historyFloorRetryTimer = null;
    }
    if (attempt > HISTORY_FLOOR_RETRY_DELAYS_MS.length) {
      markHistoryTailStale(id, ws, 'history-floor-stuck');
      return;
    }
    var delay = HISTORY_FLOOR_RETRY_DELAYS_MS[attempt - 1];
    var controller = ws.historyOperationController;
    var timer = setTimeout(function() {
      if (!ownsHistorySessionOwner(id, ws, controller)) return;
      if (ws._historyFloorRetryTimer !== timer) return;
      ws._historyFloorRetryTimer = null;
      requestHistory(id, 'history-floor-retry:' + guardReason, { force: true, watermark: false, noCache: true });
    }, delay);
    ws._historyFloorRetryTimer = timer;
  }
  function resetHistoryFloorRetry(ws) {
    if (!ws) return;
    if (ws._historyFloorRetryTimer) {
      clearTimeout(ws._historyFloorRetryTimer);
      ws._historyFloorRetryTimer = null;
    }
    ws._historyFloorRetryCount = 0;
    ws._historyFloorRetryGeneration = historyFloorGeneration(ws);
  }

  function handleHistoryAppend(id, ws, msg, newerRaw, liveTurn) {
    ws._historyCursorRecoveryPending = false;
    var previousEpoch = Math.max(0, Number(ws._historyProjectionEpoch) || 0);
    var incomingEpoch = Math.max(0, Number(msg.projection && msg.projection.epoch) || 0);
    var cursorPage = msg.mode === 'around' || msg.mode === 'newer';
    var previousOrderingEpoch = Math.max(0, Number(ws._historyOrderingEpoch) || 0);
    var incomingOrderingEpoch = Math.max(0, Number(msg.projection && msg.projection.orderingEpoch) || 0);
    // mirrors the relaxation in incrementalHistoryAdmission — this is a
    // second, redundant epoch gate handleHistory's append dispatch already
    // passed through that admission check before calling here. Once the
    // ordering epoch is established on both sides, key the append mismatch on
    // IT (a served `epochAdvanced: true` page never fails this check merely
    // because the projection epoch counter moved).
    var orderingEpochKnown = previousOrderingEpoch > 0 && incomingOrderingEpoch > 0;
    var epochMismatch = cursorPage
      ? ((orderingEpochKnown && previousOrderingEpoch !== incomingOrderingEpoch)
        || (previousOrderingEpoch === 0 && incomingOrderingEpoch === 0
          && previousEpoch > 0 && incomingEpoch > 0 && previousEpoch !== incomingEpoch))
      : (orderingEpochKnown
        ? previousOrderingEpoch !== incomingOrderingEpoch
        : (!previousEpoch || !incomingEpoch || previousEpoch !== incomingEpoch));
    if (epochMismatch) {
      ws._historyReconcileDepth = Math.max(MEMDA_HISTORY_PAGE, currentLoadedHistoryDepth(ws));
      requestHistory(id, 'memda-history-watermark-stale', { force: true, watermark: false });
      return;
    }
    // mirror handleHistoryPrepend's cursor-stale branch — a stale reply is handled before any
    // "loaded" state is latched, same as the epoch-mismatch branch above.
    if (CTM_CONV_TAIL_TRUTH_CLIENT && (msg.cursorStale === true || msg.error === 'cursor_stale')) {
      handleHistoryAppendStale(id, ws, msg, 'cursor_stale');
      return;
    }
    applyHistoryProjectionMetadata(ws, msg);
    appendHistoryPromptEntries(ws, msg);
    var current = Array.isArray(ws._durableHistoryRows) && ws._durableHistoryRows.length
      ? ws._durableHistoryRows
      : (Array.isArray(ws.auditMessages)
        ? ws.auditMessages
        : (Array.isArray(ws.messages) ? ws.messages : []));
    var incomingRows = (Array.isArray(newerRaw) ? newerRaw : []).map(normalizeHistoryMessage);
    // capture the watermark BEFORE it gets bumped below, so "server has more than the client
    // has ever seen" can be judged against what the client actually held going into this reply.
    var priorDurableWatermark = Number(ws._durableHistoryWatermark || 0) || 0;
    var serverTotal = Number.isFinite(msg.total) ? Number(msg.total) : null;
    var serverAheadOfClient = !incomingRows.length && serverTotal != null && serverTotal > priorDurableWatermark;
    if (CTM_CONV_TAIL_TRUTH_CLIENT && serverAheadOfClient) {
      handleHistoryAppendStale(id, ws, msg, 'server_ahead');
      return;
    }
    var session = state.sessions.get(id);
    if (session) {
      session.needsAttach = false;
      session._memdaHistoryRequested = true;
      session._memdaHistoryLoading = false;
      session._memdaHistoryLoaded = true;
    }
    markHistoryLoaded(id);
    if (Number.isFinite(msg.total)) ws._histTotal = Number(msg.total);
    var pageBounds = historyWindowBounds(msg, ws._histTotal, incomingRows.length);
    ws._histLoadedRanges = mergeLoadedHistoryRange(
      ws._histLoadedRanges,
      pageBounds.start,
      pageBounds.end
    );
    syncOldestLoadedHistoryOffset(ws);
    if (msg.mode === 'around') {
      ws._histHasOlder = msg.hasMore === true;
      ws._histOlderCursor = msg.olderCursor || null;
    }
    if (msg.mode === 'around' || msg.mode === 'newer') {
      ws._histHasNewer = msg.hasMoreNewer === true;
      ws._histNewerCursor = msg.newerCursor || null;
    }
    ws._durableHistoryWatermark = Math.max(
      priorDurableWatermark,
      Number(msg.total || 0) || 0
    );
    if (!incomingRows.length) {
      refreshHistoryPresentation(id);
      return;
    }
    // A page that actually delivered rows is proof forward progress resumed — clear the stale latch
    // so a later legitimate stale/empty page is treated as fresh again.
    ws._historyAppendStaleLatch = null;

    var area = document.getElementById('memda-messages-' + id);
    var visible = !!(document.getElementById('memda-session-' + id) && isMemdaSessionVisible(id));
    var wasNearBottom = area ? isNearBottom(area) : false;
    if (area && visible && !wasNearBottom) {
      ws._scrollRestore = {
        prevHeight: area.scrollHeight,
        prevTop: area.scrollTop,
        anchor: captureMemdaScrollAnchor(area),
      };
    }
    ws._durableHistoryRows = historyLifecycleCanonicalItems(ensureHistoryLifecycle(id, ws));
    syncHistoryLifecycleProjection(id, ws);
    var projectionRows = liveTurn
      ? mergeCapturedOpenTurn(ws._durableHistoryRows, liveTurn)
      : ws._durableHistoryRows.slice();
    ws.auditMessages = projectionRows.slice();
    ws.memdaTurns = null;
    ws.memdaTurnMessageCount = 0;
    ws.renderPending = true;
    rebuildHistoryIntegrity(ws, { sourceMessages: projectionRows });
    ws.messages = ws.auditMessages.slice();
    ws.messageCount = ws.messages.length;
    // funnel post-condition —
    // beacon (lane, unchanged) + one bounded forced re-sort on any residual inversion.
    applyTranscriptMutation(ws, { kind: 'page-splice' });
    applyTreeProjection(ws);
    seedInputHistoryFromMessages(ws);
    reconcileOutboxAgainstHistory(id);
    if (visible) {
      var composerSnapshot = captureComposerState(id);
      renderSession(id);
      restoreComposerState(id, composerSnapshot);
      ensurePendingThinking(id);
      if (wasNearBottom) {
        var renderedArea = document.getElementById('memda-messages-' + id);
        if (renderedArea) scrollToBottom(renderedArea, { force: true });
      }
      completePendingPromptJump(id, ws);
    }
    if (msg.mode === 'append' && msg.hasMoreNewer === true) requestNewerHistory(id, ws);
    updatePromptNav(id);
    refreshCanonicalProjections(id);
  }

  // A lazy-loaded OLDER page (scroll-up): PREPEND to the current window, re-project the parentUuid
  // tree from the larger window, and preserve the viewport (older content was added above). Additive
  // — it never flips the session to the 'loading' spinner and never runs the regression guard.
  function handleHistoryPrepend(id, ws, msg, olderRaw, liveTurn) {
    applyHistoryPromptEntries(ws, msg);
    if (msg.cursorStale === true || msg.error === 'cursor_stale') {
      if (ws._historyCursorRecoveryPending === true) return;
      ws._historyCursorRecoveryPending = true;
      var oldest = Array.isArray(ws._durableHistoryRows) ? ws._durableHistoryRows[0] : null;
      var oldestIdentity = historyMessageIdentity(oldest);
      if (oldestIdentity) {
        requestHistory(id, 'memda-history-cursor-stale', {
          force: true,
          watermark: false,
          around: oldestIdentity,
        });
      } else {
        requestHistory(id, 'memda-history-cursor-stale', { force: true, watermark: false });
      }
      return;
    }
    var previousEpoch = Math.max(0, Number(ws._historyProjectionEpoch) || 0);
    var incomingEpoch = Math.max(0, Number(msg.projection && msg.projection.epoch) || 0);
    var previousOrderingEpoch = Math.max(0, Number(ws._historyOrderingEpoch) || 0);
    var incomingOrderingEpoch = Math.max(0, Number(msg.projection && msg.projection.orderingEpoch) || 0);
    var generationChanged = previousOrderingEpoch > 0 && incomingOrderingEpoch > 0
      ? previousOrderingEpoch !== incomingOrderingEpoch
      : (previousEpoch > 0 && incomingEpoch > 0 && previousEpoch !== incomingEpoch);
    if (generationChanged) {
      if (ws._historyCursorRecoveryPending === true) return;
      ws._historyCursorRecoveryPending = true;
      ws._historyReconcileDepth = Math.max(MEMDA_HISTORY_PAGE, currentLoadedHistoryDepth(ws));
      requestHistory(id, 'memda-history-generation-changed', {
        force: true,
        watermark: false,
        limit: Math.min(ws._historyReconcileDepth, MEMDA_HISTORY_PAGE),
      });
      return;
    }
    applyHistoryProjectionMetadata(ws, msg);
    if (Number.isFinite(msg.total)) ws._histTotal = Number(msg.total);
    ws._histHasOlder = msg.hasMore === true;
    ws._histOlderCursor = msg.olderCursor || null;
    ws._histHasNewer = msg.hasMoreNewer === true || ws._histHasNewer === true;
    if (msg.newerCursor) ws._histNewerCursor = msg.newerCursor;
    if (!Array.isArray(olderRaw) || olderRaw.length === 0) {
      refreshHistoryPresentation(id);
      return;
    }

    var older = [];
    var current = Array.isArray(ws._durableHistoryRows) && ws._durableHistoryRows.length
      ? ws._durableHistoryRows
      : (Array.isArray(ws.auditMessages)
        ? ws.auditMessages
        : (Array.isArray(ws.messages) ? ws.messages : []));
    var previousVisibleMessages = Array.isArray(ws.messages) ? ws.messages.slice() : [];
    var previousHistoryView = ws.historyView || 'branch';
    var seen = Object.create(null);
    for (var currentIndex = 0; currentIndex < current.length; currentIndex++) {
      var currentIdentity = historyMessageIdentity(current[currentIndex]);
      if (currentIdentity) seen[currentIdentity] = true;
    }
    for (var i = 0; i < olderRaw.length; i++) {
      var normalizedOlder = normalizeHistoryMessage(olderRaw[i]);
      var olderIdentity = historyMessageIdentity(normalizedOlder);
      if (olderIdentity && seen[olderIdentity]) continue;
      if (olderIdentity) seen[olderIdentity] = true;
      older.push(normalizedOlder);
    }
    var earliestLoadedStart = Array.isArray(ws._histLoadedRanges) && ws._histLoadedRanges.length
      ? Math.max(0, Number(ws._histLoadedRanges[0][0]) || 0)
      : Math.max(0, ws._histTotal - olderRaw.length);
    var prependBounds = historyWindowBounds(msg, ws._histTotal, olderRaw.length, {
      start: Math.max(0, earliestLoadedStart - olderRaw.length),
      end: earliestLoadedStart,
    });
    ws._histLoadedRanges = mergeLoadedHistoryRange(
      ws._histLoadedRanges,
      prependBounds.start,
      prependBounds.end
    );
    syncOldestLoadedHistoryOffset(ws);
    if (!older.length) {
      advanceHistoryReconciliation(id, ws);
      refreshHistoryPresentation(id);
      return;
    }

    var area = document.getElementById('memda-messages-' + id);
    var visible = !!(document.getElementById('memda-session-' + id) && isMemdaSessionVisible(id));
    var scrollBefore = area && visible
      ? { height: area.scrollHeight, top: area.scrollTop }
      : null;
    if (area && visible) {
      ws._scrollRestore = {
        prevHeight: area.scrollHeight,
        prevTop: area.scrollTop,
        anchor: captureMemdaScrollAnchor(area),
      };
    }

    ws.historyRepairWarning = '';
    var candidateHistoryRows = mergeHistoryRowsByIdentity(older, current);
    if (candidateHistoryRows.length < current.length) {
      recordMemdaHistoryRepairMetric('memda_history_scrollback_dropped_total');
      console.error('[memda-history-repair]', JSON.stringify({
        failure: 'prepend_durable_shrink',
        sessionId: id,
        before: current.length,
        after: candidateHistoryRows.length,
        incoming: older.length,
      }));
      candidateHistoryRows = older.concat(current);
      ws.historyRepairWarning = 'History changed while loading. Existing messages were preserved.';
    }
    ws._durableHistoryRows = historyLifecycleCanonicalItems(ensureHistoryLifecycle(id, ws));
    if (ws._durableHistoryRows.length < candidateHistoryRows.length) {
      ws.historyRepairWarning = 'History changed while loading. Existing messages were preserved.';
    }
    syncHistoryLifecycleProjection(id, ws);
    var projectionRows = liveTurn
      ? mergeCapturedOpenTurn(ws._durableHistoryRows, liveTurn)
      : ws._durableHistoryRows.slice();
    ws.auditMessages = projectionRows.slice();
    ws.memdaTurns = null;
    ws.memdaTurnMessageCount = 0;
    rebuildHistoryIntegrity(ws, { sourceMessages: projectionRows });
    ws.messages = ws.auditMessages.slice();
    ws.messageCount = ws.messages.length;
    // funnel post-condition —
    // beacon (lane, unchanged) + one bounded forced re-sort on any residual inversion.
    applyTranscriptMutation(ws, { kind: 'page-splice' });
    applyTreeProjection(ws);
    if (!ws.historyIntegrityError) setHistoryView(ws, previousHistoryView);
    if (older.length > 0 && ws.messages.length <= previousVisibleMessages.length) {
      recordMemdaHistoryRepairMetric('memda_history_prepend_novisible_total');
      console.error('[memda-history-repair]', JSON.stringify({
        failure: 'prepend_no_visible_growth',
        sessionId: id,
        before: previousVisibleMessages.length,
        after: ws.messages.length,
        incoming: older.length,
        adoptedIslands: Number(ws._branchTree?.integrity?.adoptedIslandCount || 0),
        adoptedRootPrompts: Number(ws._branchTree?.integrity?.adoptedRootPromptCount || 0),
      }));
      ws.messages = mergeHistoryRowsByIdentity(older, previousVisibleMessages);
      ws.activeBranchMessages = ws.messages.slice();
      ws.messageCount = ws.messages.length;
      ws.historyRepairWarning = 'History could not be projected safely. Showing the additive linear record.';
    }
    ws._durableHistoryWatermark = Math.max(
      Number(ws._durableHistoryWatermark || 0) || 0,
      Number(ws._histTotal || 0) || 0
    );

    if (visible) {
      var composerSnapshot = captureComposerState(id);
      var incrementallyPrepended = prependHistoryTurnsIncrementally(
        area,
        id,
        ws,
        previousVisibleMessages,
        scrollBefore
      );
      if (incrementallyPrepended) ws._scrollRestore = null;
      else renderSession(id);
      if (ws.historyRepairWarning) {
        showHistoryRepairWarning(area, ws.historyRepairWarning, id, ws, ws.messages.length > 0);
      }
      restoreComposerState(id, composerSnapshot);
      // A prepend can land mid-turn; restore the live thinking indicator the
      // full re-render dropped (internally no-ops when not generating).
      ensurePendingThinking(id);
    } else {
      ws._scrollRestore = null;
    }
    updatePromptNav(id);
    refreshCanonicalProjections(id);
    advanceHistoryReconciliation(id, ws);
  }

  function incrementalHistoryAdmission(ws, msg) {
    if (msg.cursorStale === true || msg.error === 'cursor_stale') {
      return { accepted: false, reason: 'cursor_stale' };
    }
    var previousEpoch = Math.max(0, Number(ws._historyProjectionEpoch) || 0);
    var incomingEpoch = Math.max(0, Number(msg.projection && msg.projection.epoch) || 0);
    var previousOrderingEpoch = Math.max(0, Number(ws._historyOrderingEpoch) || 0);
    var incomingOrderingEpoch = Math.max(0, Number(msg.projection && msg.projection.orderingEpoch) || 0);
    if (msg.mode === 'prepend') {
      var generationChanged = previousOrderingEpoch > 0 && incomingOrderingEpoch > 0
        ? previousOrderingEpoch !== incomingOrderingEpoch
        : (previousEpoch > 0 && incomingEpoch > 0 && previousEpoch !== incomingEpoch);
      return generationChanged
        ? { accepted: false, reason: 'ordering_generation_changed' }
        : { accepted: true, reason: 'accepted' };
    }
    // a served append whose projection epoch advanced (`epochAdvanced: true`) while the
    // ORDERING epoch is unchanged is an admitted page, not a stale one — the row order
    // itself never moved, only the epoch counter did. Key the append admission on the
    // ordering epoch once it is established on both sides; fall back to the legacy
    // projection-epoch comparison below for a legacy server that never sends orderingEpoch.
    if (msg.mode === 'append' && previousOrderingEpoch > 0 && incomingOrderingEpoch > 0) {
      return previousOrderingEpoch !== incomingOrderingEpoch
        ? { accepted: false, reason: 'generation_changed' }
        : { accepted: true, reason: 'accepted' };
    }
    var cursorPage = msg.mode === 'around' || msg.mode === 'newer';
    var epochMismatch = cursorPage
      ? ((previousOrderingEpoch > 0 && incomingOrderingEpoch > 0
          && previousOrderingEpoch !== incomingOrderingEpoch)
        || (previousOrderingEpoch === 0 && incomingOrderingEpoch === 0
          && previousEpoch > 0 && incomingEpoch > 0 && previousEpoch !== incomingEpoch))
      : (!previousEpoch || !incomingEpoch || previousEpoch !== incomingEpoch);
    return epochMismatch
      ? { accepted: false, reason: 'generation_changed' }
      : { accepted: true, reason: 'accepted' };
  }

  // a `cursor_expired` reply carries `resume: { mode:
  // 'replace', projectionEpoch, orderingEpoch, newestKey, total }` — epochs the
  // server has ALREADY moved past. Adopt them directly (never through
  // applyHistoryProjectionMetadata with a bare `{epoch}` object, which would also
  // stomp `valid`/`status`/`error`/`diagnostics`) and send exactly ONE
  // watermark-free replace per distinct `resume.projectionEpoch` — never an
  // `around` probe, since the v2 anchor lookup is what expired the cursor.
  function handleHistoryCursorExpired(id, ws, msg) {
    var resume = msg.resume || {};
    var epoch = Math.max(0, Number(resume.projectionEpoch) || 0);
    var orderingEpoch = Math.max(0, Number(resume.orderingEpoch) || 0);
    if (msg.projection && typeof msg.projection === 'object') {
      applyHistoryProjectionMetadata(ws, {
        projection: Object.assign({}, msg.projection, { epoch: epoch, orderingEpoch: orderingEpoch }),
      });
    } else {
      ws._historyProjectionEpoch = epoch;
      ws._historyOrderingEpoch = orderingEpoch;
    }
    if (ws._historyExpiredRecoveryEpoch === epoch) return false;
    ws._historyExpiredRecoveryEpoch = epoch;
    return requestHistory(id, 'memda-history-cursor-expired', {
      force: true,
      watermark: false,
      limit: Math.min(currentLoadedHistoryDepth(ws) || MEMDA_HISTORY_PAGE, MEMDA_HISTORY_PAGE),
    });
  }

  // The `around` recovery page can itself come back cursor-stale (the projection moved
  // again while it was in flight). Dropping it left `_historyCursorRecoveryPending` set
  // forever — it only clears when a `history`-lane (replace) operation settles — so no
  // watermark-free replace was ever sent, the client's projection epoch never re-synced
  // and the "history may be incomplete" strip stuck at idle. Release the latch for that
  // case and fall through to the replace reconcile below, bounded to one escalation per
  // HISTORY_APPEND_STALE_LATCH_MS (inside the window the existing stale notice stands).
  function recoverRejectedHistoryPage(id, ws, msg, reason) {
    if (!ws) return false;
    // a `cursor_expired` reply carries `resume` — adopt its epochs and
    // recover BEFORE any of the legacy latch logic below (which is the
    // fallback path for an old server that sends `cursorStale: true` with no
    // `resume` at all). Only for the reasons an expiry
    // producer actually sets today — a reply carrying `resume` that was rejected
    // for an unrelated reason (e.g. `generation_stale`) must not enter recovery.
    var resumeEligibleReason = reason === 'cursor_stale'
      || reason === 'cursor_expired'
      || reason === 'generation_changed'
      || reason === 'ordering_generation_changed';
    if (msg && msg.resume && typeof msg.resume === 'object' && resumeEligibleReason) {
      return handleHistoryCursorExpired(id, ws, msg);
    }
    if (!resumeEligibleReason) return false;
    var staleRecoveryReply = reason === 'cursor_stale'
      && ws._historyCursorRecoveryPending === true
      && (msg.mode === 'around' || msg.mode === 'newer');
    if (staleRecoveryReply) {
      var escalatedAt = Number(ws._historyCursorRecoveryEscalatedAt || 0);
      if (Date.now() - escalatedAt < HISTORY_APPEND_STALE_LATCH_MS) return false;
      ws._historyCursorRecoveryEscalatedAt = Date.now();
    } else if (ws._historyCursorRecoveryPending === true) return false;
    ws._historyCursorRecoveryPending = !staleRecoveryReply;
    if (reason === 'cursor_stale' && !staleRecoveryReply) {
      var oldest = Array.isArray(ws._durableHistoryRows) ? ws._durableHistoryRows[0] : null;
      var oldestIdentity = historyMessageIdentity(oldest);
      requestHistory(id, 'memda-history-cursor-stale', {
        force: true,
        watermark: false,
        around: oldestIdentity || undefined,
      });
      return true;
    }
    ws._historyReconcileDepth = Math.max(MEMDA_HISTORY_PAGE, currentLoadedHistoryDepth(ws));
    requestHistory(id, msg.mode === 'prepend'
      ? 'memda-history-generation-changed'
      : 'memda-history-watermark-stale', {
      force: true,
      watermark: false,
      limit: Math.min(ws._historyReconcileDepth, MEMDA_HISTORY_PAGE),
    });
    return true;
  }

  function decorateHistoryLifecycleDecision(lifecycle, operation, decision, before) {
    decision = decision || { applied: false, reason: 'unknown' };
    decision.coverageBefore = before.coverage;
    decision.freshnessBefore = before.freshness;
    decision.presentationBefore = before.presentation;
    decision.request = decision.operation || operation || null;
    return decision;
  }

  function handleHistory(msg, transport) {
    var id = msg.id;
    var ws = getState(id);
    if (!ws) return;
    var requestId = Number(msg.historyRequestId || 0);
    var messages = Array.isArray(msg.messages) ? msg.messages.slice() : [];
    // fall back to the v2 envelope's `result.transient` marker when the legacy
    // `msg.degraded` flag is absent, so a canonical-reader-unavailable/pending push still
    // schedules the auto-retry instead of latching a false-empty history.
    // a fresh-lane catch-up page is transient too (`result.reason 'rows_behind'`),
    // but it is CONTENT, not a fault — never arm the degraded copy, the auto-retry or the
    // "unavailable" + HTTP-fallback path for it. The case above (an importing push)
    // is transient WITHOUT being a catch-up page, so it stays degraded.
    var resultTransient = !!(msg.result && msg.result.transient === true);
    var catchUpTransient = resultTransient
      && (msg.catchingUp === true || (msg.result && msg.result.reason) === 'rows_behind');
    var degraded = msg.degraded === true || (resultTransient && !catchUpTransient);
    var degradedReason = String(
      msg.degradedReason || (resultTransient && msg.result && msg.result.reason) || 'meta_unavailable'
    );
    var lifecycle = ensureHistoryLifecycle(id, ws);
    var lifecycleBefore = {
      coverage: historyCoverageTelemetryValue(lifecycle),
      freshness: String(lifecycle.freshness && lifecycle.freshness.state || 'unknown'),
      presentation: deriveHistoryPresentation(
        lifecycle, ensureHistoryOperationController(id, ws)
      ),
    };
    var lifecycleDecision = null;
    var controller = ensureHistoryOperationController(id, ws);
    // The observation view is bound to the ACTUAL local transport of this invocation (undefined
    // still means websocket, exactly as admission already spelled it), never to the frame's own
    // wire labels, and the carrier is captured ONCE here so both envelope builds below — the
    // admission envelope and the nested lifecycle one — receive the same immutable copy even if
    // an admission callback mutates `msg`.
    var localTransport = transport === undefined ? 'websocket' : transport;
    var historyObservationView = localTransport === 'http'
      ? 'conversation-v2'
      : (localTransport === 'websocket' ? 'memda-messages-v2' : null);
    var historyObservations = historyObservationFields(msg, historyObservationView);
    var normalizedEnvelope = historyLifecycleEnvelopeFromMessage(
      id, msg, messages, historyObservations
    );
    var transportAdmission = controller.admit(normalizedEnvelope, localTransport);
    function applyLifecycle(items, reducerAdmission) {
      var envelope = historyLifecycleEnvelopeFromMessage(id, msg, items, historyObservations);
      var projectionBefore = snapshotHistoryProjection(lifecycle);
      try {
        lifecycleDecision = decorateHistoryLifecycleDecision(
          lifecycle,
          transportAdmission.operation,
          applyHistoryLifecycleEnvelope(
            lifecycle,
            envelope,
            reducerAdmission,
            {
              controller: controller,
              ticket: transportAdmission.ticket,
              operation: transportAdmission.operation,
            }
          ),
          lifecycleBefore
        );
      } catch (error) {
        restoreHistoryProjection(lifecycle, projectionBefore);
        controller.settle(transportAdmission.ticket, {
          status: 'failed', reason: 'projection_apply_failed',
        });
        lifecycleDecision = decorateHistoryLifecycleDecision(
          lifecycle,
          transportAdmission.operation,
          { applied: false, reason: 'projection_apply_failed', operation: transportAdmission.operation },
          lifecycleBefore
        );
        console.warn('[Memda history] projection apply failed', error);
      }
      if (lifecycleDecision.applied && ws._historyGenerationScrollRestore) {
        ws._historyGenerationScrollRender = ws._historyGenerationScrollRestore;
        ws._historyGenerationScrollRestore = null;
      }
      if (lifecycleDecision.generationReset) {
        recordHistoryProtocolEvent(id, ws, 'history_generation_reset_total', {
          requestId: transportAdmission.operation.requestId,
          cycleId: transportAdmission.operation.cycleId,
          oldGeneration: lifecycleDecision.previousGeneration,
          newGeneration: lifecycleDecision.nextGeneration,
          oldIdentityHash: historyLifecycleSessionHash(
            lifecycleDecision.previousTimelineIdentity
          ),
          newIdentityHash: historyLifecycleSessionHash(
            lifecycleDecision.nextTimelineIdentity
          ),
          pendingOperationsFenced: lifecycleDecision.pendingOperationsFenced,
        });
      }
      return lifecycleDecision;
    }
    function finishRejectedLifecycle(decision) {
      if (decision.reason === 'cursor_not_advanced') {
        ws.historyError = 'History pagination stopped because the server repeated the same cursor.';
        ws._historyDegraded = true;
        renderSession(id);
      }
      recordHistoryLifecycleTelemetry(id, ws, decision);
    }
    function applyAcceptedHistoryMetadata() {
      ws.historyParentAdoptionEnabled = Object.prototype.hasOwnProperty.call(
        msg,
        'historyParentAdoptionEnabled',
      )
        ? msg.historyParentAdoptionEnabled !== false
        : msg.historyRepairEnabled !== false;
      noteMemdaAppliedEvent(ws, 'history');
      if (ws.isGenerating) { for (var histIdx = 0; histIdx < messages.length; histIdx++) { var histRow = messages[histIdx]; if (!histRow || histRow.role !== 'assistant') continue; var histRawTs = histRow.timestamp; var histTs = typeof histRawTs === 'number' ? histRawTs : Date.parse(histRawTs || ''); if (Number.isFinite(histTs) && histTs > Number(ws._lastContentPartAt || 0)) ws._lastContentPartAt = histTs; } }
      ws._viewBehindSeconds = Number(msg.projectionLagBytes || 0) > 0
        ? Math.max(0, Number(msg.projectionLagSeconds || 0))
        : 0;
      // a catching-up page can arrive with no live turn running (e.g. a reconnect
      // tail-lag) — start the shared 1s ticker so the stall check still has a beat.
      if (lifecycle.catchUp && lifecycle.catchUp.active) startMemdaLivenessTicker(id, ws);
      renderWorkBar(id);
      if (degraded) {
        ws._historyDegraded = true;
        ws.historyDegradedReason = degradedReason;
        scheduleHistoryAutoRetry(id, degradedReason);
      }
    }
    if (!transportAdmission.accepted) {
      var rejectedOperation = transportAdmission.operation;
      var incomingCursor = Object.prototype.hasOwnProperty.call(msg, 'requestedCursor')
        ? msg.requestedCursor
        : (msg.request && msg.request.requestedCursor);
      var cursorComparison = incomingCursor === undefined
        ? 'missing'
        : (rejectedOperation
          && historyLifecycleSessionHash(incomingCursor) === historyLifecycleSessionHash(
            rejectedOperation.cursor
          ) ? 'match' : 'mismatch');
      recordHistoryProtocolEvent(id, ws, 'history_reply_rejected', {
        requestId: requestId,
        cycleId: rejectedOperation ? rejectedOperation.cycleId : Number(msg.historyCycleId || 0),
        lane: rejectedOperation ? rejectedOperation.lane : '',
        mode: rejectedOperation ? rejectedOperation.mode : (msg.mode || msg.historyMode || ''),
        transport: rejectedOperation ? rejectedOperation.transport : '',
        contractVersion: Number(msg.historyContractVersion || 0),
        reason: transportAdmission.reason,
        generationDelta: rejectedOperation && msg.requestedGeneration != null
          ? Number(msg.requestedGeneration) - Number(rejectedOperation.requestedGeneration || 0)
          : null,
        cursorComparison: cursorComparison,
      });
      refreshHistoryPresentation(id);
      return;
    }
    var liveTurn = captureLiveTurnState(id, ws);
    var durableOpenActivity = latestOpenTurnActivityMessage(messages);
    if (durableOpenActivity && (liveTurn || ws.isGenerating)) {
      if (!liveTurn) liveTurn = { currentAssistant: null, hadLiveDom: true, openMessages: [] };
      liveTurn.currentAssistant = hydrateAssistantFromOpenActivity(
        liveTurn.currentAssistant,
        durableOpenActivity
      );
    }
    if (liveTurn) {
      messages = messages.filter(function(m) { return !isOpenTurnActivityMessage(m); });
    }
    // honest-fallback marker from
    // getSelectedMemdaHistoryWindow — set whenever the served store's memda-history cutover is
    // not 'active', regardless of which store (legacy or v2-partial) is richer. Stashed on the
    // lifecycle object (not the coverage/gap machinery) so it survives across renders the same
    // way `coverage` does; consumed by _renderHistoryContentStatus below.
    lifecycle.importProgress = (msg.importProgress && typeof msg.importProgress === 'object')
      ? msg.importProgress : null;
    var operation = transportAdmission.operation;
    msg = Object.assign({}, msg, { mode: operation.mode });
    if (transportAdmission.legacy) {
      recordHistoryProtocolEvent(id, ws, 'history_reply_legacy_contract', {
        requestId: transportAdmission.operation.requestId,
        cycleId: transportAdmission.operation.cycleId,
        lane: transportAdmission.operation.lane,
        mode: transportAdmission.operation.mode,
        transport: transportAdmission.operation.transport,
        contractVersion: Number(msg.historyContractVersion || 0),
        reason: 'legacy_contract',
      });
    }
    if (degraded && messages.length === 0) {
      // a `cursor_expired` reply is ALSO a zero-row transient page
      // (`result.transient: true`), so it lands in this branch before the
      // append/prepend dispatch below ever sees it. Route it through the
      // epoch-adopting recovery instead of the generic "history unavailable" +
      // HTTP-fallback presentation — this is honest recovery, not a fault.
      if (msg.resume && typeof msg.resume === 'object') {
        var cursorExpiredApplied = applyLifecycle(messages).applied;
        handleHistoryCursorExpired(id, ws, msg);
        if (cursorExpiredApplied) recordHistoryLifecycleTelemetry(id, ws, lifecycleDecision);
        else finishRejectedLifecycle(lifecycleDecision);
        refreshHistoryPresentation(id);
        return;
      }
      if (!applyLifecycle(messages).applied) {
        finishRejectedLifecycle(lifecycleDecision);
        refreshHistoryPresentation(id);
        return;
      }
      applyAcceptedHistoryMetadata();
      presentHistoryUnavailable(id, ws, degradedReason, '', operation.mode);
      void fetchHistoryFallbackHttp(id, degradedReason, operation.requestId);
      recordHistoryLifecycleTelemetry(id, ws, lifecycleDecision);
      return;
    }
    // Older page (scroll-up lazy-load) is additive — handle it separately from the destructive
    // replace path below.
    if (operation.mode === 'prepend') {
      var prependAdmission = incrementalHistoryAdmission(ws, msg);
      if (!prependAdmission.accepted) {
        var rejectedPrepend = applyLifecycle(messages, prependAdmission);
        recoverRejectedHistoryPage(id, ws, msg, rejectedPrepend.reason);
        finishRejectedLifecycle(rejectedPrepend);
        refreshHistoryPresentation(id);
        return;
      }
      if (!applyLifecycle(messages.map(normalizeHistoryMessage)).applied) {
        finishRejectedLifecycle(lifecycleDecision);
        return;
      }
      applyAcceptedHistoryMetadata();
      handleHistoryPrepend(id, ws, msg, messages, liveTurn);
      recordHistoryLifecycleTelemetry(id, ws, lifecycleDecision);
      return;
    }
    if (operation.mode === 'append' || operation.mode === 'newer' || operation.mode === 'around') {
      var appendAdmission = incrementalHistoryAdmission(ws, msg);
      if (!appendAdmission.accepted) {
        var rejectedAppend = applyLifecycle(messages, appendAdmission);
        recoverRejectedHistoryPage(id, ws, msg, rejectedAppend.reason);
        finishRejectedLifecycle(rejectedAppend);
        refreshHistoryPresentation(id);
        return;
      }
      if (!applyLifecycle(messages.map(normalizeHistoryMessage)).applied) {
        finishRejectedLifecycle(lifecycleDecision);
        return;
      }
      applyAcceptedHistoryMetadata();
      handleHistoryAppend(id, ws, msg, messages, liveTurn);
      recordHistoryLifecycleTelemetry(id, ws, lifecycleDecision);
      return;
    }
    var composerSnapshot = captureComposerState(id);
    // The server's TOTAL durable count for this session (windowed serves send only a PAGE of it).
    var serverTotal = Number.isFinite(msg.total) ? Number(msg.total) : null;
    if (msg.error && (!Array.isArray(messages) || messages.length === 0)) {
      if (!applyLifecycle(messages).applied) {
        restoreComposerState(id, composerSnapshot);
        finishRejectedLifecycle(lifecycleDecision);
        return;
      }
      applyAcceptedHistoryMetadata();
      presentHistoryUnavailable(id, ws, degradedReason, msg.error, operation.mode);
      void fetchHistoryFallbackHttp(id, degradedReason, operation.requestId);
      restoreComposerState(id, composerSnapshot);
      recordHistoryLifecycleTelemetry(id, ws, lifecycleDecision);
      return;
    }

    // --- Completeness/regression guard (append-only durable invariant) ----
    // The Memda jsonl is append-only, so the durable LINEAR history delivered
    // here only ever grows. A non-authoritative refetch (a stray
    // memda-transcript-append on an idle session, or a partial/empty disk read
    // on the server) that delivers FEWER durable rows than we've already shown is
    // stale — letting the destructive `ws.messages = []` below apply it would
    // collapse a finished thread down to "only the prompt". Ignore it and keep
    // the current render. Growth and equal-size refreshes still pass through.
    if (_hasRenderableMessages(ws)) {
      // Use the server TOTAL (not the window size) so a small newest page is not mistaken for a
      // shrunk history. Falls back to the delivered count for a legacy (non-windowed) serve.
      var incomingDurable = serverTotal != null ? serverTotal : durableCount(messages, liveTurn);
      var durableFloor = Number(ws._durableHistoryWatermark || 0) || 0;
      if (durableFloor > 0 && incomingDurable < durableFloor) {
        var guardSession = state.sessions.get(id);
        if (guardSession) {
          guardSession.needsAttach = false;
          guardSession._memdaHistoryRequested = true;
          guardSession._memdaHistoryLoading = false;
          guardSession._memdaHistoryLoaded = true;
        }
        markHistoryLoaded(id);            // settle to 'loaded' so no retry storm
        restoreComposerState(id, composerSnapshot);
        applyLifecycle(messages, { accepted: false, reason: 'durable_floor_preserved' });
        recordHistoryLifecycleTelemetry(id, ws, lifecycleDecision);
        if (CTM_CONV_TAIL_TRUTH_CLIENT) scheduleHistoryFloorRetry(id, ws, 'durable_floor_preserved');
        return;                           // keep the current render untouched
      }
      var currentDurable = durableCount(ws.messages, null);
      if (ws.isGenerating && ws._currentAssistant && !liveTurn && incomingDurable <= currentDurable) {
        var activeGuardSession = state.sessions.get(id);
        if (activeGuardSession) {
          activeGuardSession.needsAttach = false;
          activeGuardSession._memdaHistoryRequested = true;
          activeGuardSession._memdaHistoryLoading = false;
          activeGuardSession._memdaHistoryLoaded = true;
        }
        markHistoryLoaded(id);
        restoreComposerState(id, composerSnapshot);
        applyLifecycle(messages, { accepted: false, reason: 'open_turn_preserved' });
        recordHistoryLifecycleTelemetry(id, ws, lifecycleDecision);
        if (CTM_CONV_TAIL_TRUTH_CLIENT) scheduleHistoryFloorRetry(id, ws, 'open_turn_preserved');
        return;
      }
      if (hasCompletedTurnActivityMessage(ws.messages)
        && !hasCompletedTurnActivityMessage(messages)
        && incomingDurable <= currentDurable) {
        var activityGuardSession = state.sessions.get(id);
        if (activityGuardSession) {
          activityGuardSession.needsAttach = false;
          activityGuardSession._memdaHistoryRequested = true;
          activityGuardSession._memdaHistoryLoading = false;
          activityGuardSession._memdaHistoryLoaded = true;
        }
        markHistoryLoaded(id);
        restoreComposerState(id, composerSnapshot);
        applyLifecycle(messages, { accepted: false, reason: 'completed_turn_preserved' });
        recordHistoryLifecycleTelemetry(id, ws, lifecycleDecision);
        if (CTM_CONV_TAIL_TRUTH_CLIENT) scheduleHistoryFloorRetry(id, ws, 'completed_turn_preserved');
        return;
      }
      // A page that cleared all three floor guards is proof forward progress resumed — reset the
      // bounded-retry counter/generation so a later legitimate regression gets its own 3 attempts.
      if (CTM_CONV_TAIL_TRUTH_CLIENT) resetHistoryFloorRetry(ws);
    }

    // A history request can start before the active prompt's submit-time row is
    // visible to the read worker and complete after live progress has begun. The
    // response is authoritative for settled history, but not for the open turn.
    // Reattach that captured suffix by its client-minted durable identity so the
    // live assistant cannot be grafted onto the preceding prompt.
    if (liveTurn) messages = mergeCapturedOpenTurn(messages, liveTurn);

    var normalizedMessages = [];
    for (var i = 0; i < messages.length; i++) {
      normalizedMessages.push(normalizeHistoryMessage(messages[i]));
    }
    if (liveTurn && liveTurn.currentAssistant) {
      reconcileLiveNarration(liveTurn.currentAssistant, normalizedMessages);
    }
    var normalizedBeforeBackfill = normalizedMessages.length;
    normalizedMessages = backfillCompletedTurnActivityMessages(normalizedMessages, ws._lastAssistantToolCalls);
    var reasoningParity = compareReasoningParity(id, ws, normalizedMessages);
    if (reasoningParity === false) {
      normalizedMessages = preserveReasoningParityExpectation(ws, normalizedMessages);
      scheduleReasoningParityReconcile(id, ws);
    }
    var previousRows = Array.isArray(ws._durableHistoryRows) ? ws._durableHistoryRows : [];
    var previousHasOlder = ws._histHasOlder === true;
    var previousOlderCursor = ws._histOlderCursor || null;
    var previousOrderingEpoch = Math.max(0, Number(ws._historyOrderingEpoch) || 0);
    var incomingOrderingEpoch = Math.max(0, Number(msg.projection && msg.projection.orderingEpoch) || 0);
    var sameOrdering = previousOrderingEpoch === incomingOrderingEpoch
      || previousOrderingEpoch === 0
      || incomingOrderingEpoch === 0;
    var preserveLoadedPrefix = Number(msg.offset || 0) === 0
      && previousRows.length > normalizedMessages.length
      && sameOrdering;
    var recentImportRows = mergeRecentHistoryDuringImport(previousRows, normalizedMessages, {
      importProgress: lifecycle.importProgress,
      sameOrdering: sameOrdering,
    });
    var preservingRecentImport = recentImportRows !== normalizedMessages;
    var mergedHistoryRows = preservingRecentImport
      ? recentImportRows
      : (preserveLoadedPrefix ? mergeNewestHistoryPage(previousRows, normalizedMessages) : null);
    if (mergedHistoryRows) normalizedMessages = mergedHistoryRows;

    if (!applyLifecycle(normalizedMessages).applied) {
      restoreComposerState(id, composerSnapshot);
      finishRejectedLifecycle(lifecycleDecision);
      return;
    }
    applyAcceptedHistoryMetadata();
    applyHistoryPromptEntries(ws, msg);
    // client half: an admitted replace page answers the cursor_expired
    // recovery too — release every recovery latch, not just the older one, so a
    // later expiry at a genuinely new epoch is never dropped as a duplicate. Gated
    // on a recovery actually being in flight (`_historyExpiredRecoveryEpoch` set)
    // so an ordinary replace page never wipes the 30s anti-thrash bound
    // (`_historyCursorRecoveryEscalatedAt`) out from under an unrelated,
    // still-bounded around/replace escalation.
    ws._historyCursorRecoveryPending = false;
    // -1 is the sentinel (see the memdaState default above) -- reset to -1, not 0,
    // so a subsequent epoch-0 expiry is never mistaken for a duplicate of "no recovery".
    if (ws._historyExpiredRecoveryEpoch !== -1) {
      ws._historyCursorRecoveryEscalatedAt = 0;
      ws._historyExpiredRecoveryEpoch = -1;
    }
    var session = state.sessions.get(id);
    if (session) {
      session.needsAttach = false;
      session._memdaHistoryRequested = true;
      session._memdaHistoryLoading = false;
      session._memdaHistoryLoaded = true;
    }
    markHistoryLoaded(id);
    if (!degraded) {
      ws._historyDegraded = false;
      ws.historyDegradedReason = '';
      ws._historyAutoRetryAttempts = 0;
      if (ws._historyAutoRetryTimer) clearTimeout(ws._historyAutoRetryTimer);
      ws._historyAutoRetryTimer = 0;
    }
    ws.historyConfirmedEmpty = deriveHistoryPresentation(lifecycle).mode === 'empty';

    ws.historyRepairWarning = '';
    ws.messages = [];
    ws.auditMessages = [];
    ws.messageCount = 0;
    ws.totalCost = 0;
    ws._currentAssistant = null;
    ws.memdaTurns = null;
    ws.memdaTurnMessageCount = 0;

    var projectedTurns = Array.isArray(msg.memdaTurns) ? msg.memdaTurns : (Array.isArray(msg.turns) ? msg.turns : null);
    if (!mergedHistoryRows && Array.isArray(projectedTurns) && normalizedMessages.length === normalizedBeforeBackfill) {
      ws.memdaTurns = cloneJsonSafe(projectedTurns, projectedTurns);
      ws.memdaTurnMessageCount = normalizedMessages.length;
    }
    ws._durableHistoryRows = historyLifecycleCanonicalItems(lifecycle);
    ws.auditMessages = ws._durableHistoryRows.slice();
    if (liveTurn) {
      setMemdaGenerating(id, ws, true);
      ws._currentAssistant = liveTurn.currentAssistant;
    }
    // Window/pagination state from the server page metadata: how many durable messages exist in
    // total, whether older pages remain, and how far back we've loaded (offset from the newest end).
    applyHistoryProjectionMetadata(ws, msg);
    ws._histTotal = serverTotal != null ? serverTotal : messages.length;
    var incomingBounds = historyWindowBounds(msg, ws._histTotal, messages.length);
    ws._histLoadedRanges = mergedHistoryRows
      ? mergeLoadedHistoryRange(ws._histLoadedRanges, incomingBounds.start, incomingBounds.end)
      : mergeLoadedHistoryRange([], incomingBounds.start, incomingBounds.end);
    if (mergedHistoryRows) {
      var tailRange = ws._histLoadedRanges.find(function(range) {
        return Number(range[0]) <= incomingBounds.start && Number(range[1]) >= incomingBounds.end;
      });
      var tailHasGapBefore = !!tailRange && Number(tailRange[0]) > 0;
      ws._histHasOlder = msg.hasMore === true && tailHasGapBefore;
      ws._histOlderCursor = ws._histHasOlder
        ? ((ws._histLoadedRanges.length === 1 && previousHasOlder)
          ? previousOlderCursor
          : (msg.olderCursor || previousOlderCursor))
        : null;
    } else {
      ws._histHasOlder = msg.hasMore === true;
      ws._histOlderCursor = msg.olderCursor || null;
    }
    syncOldestLoadedHistoryOffset(ws);
    ws._histHasNewer = msg.hasMoreNewer === true;
    ws._histNewerCursor = msg.newerCursor || null;
    // Raise the durable high-watermark from the server TOTAL (the window only holds a page) so a
    // later partial refetch can't regress below what the session durably contains.
    ws._durableHistoryWatermark = Math.max(
      Number(ws._durableHistoryWatermark || 0) || 0,
      serverTotal != null ? serverTotal : durableCount(ws.auditMessages, liveTurn)
    );
    rebuildHistoryIntegrity(ws, {
      contextSnapshot: msg.contextSnapshot || msg.context_snapshot || null,
      sourceMessages: ws._durableHistoryRows
    });
    ws.messages = ws.auditMessages.slice();
    ws.messageCount = ws.messages.length;
    // existing replace funnel
    // ran above (routed through, not around); this is its funnel post-condition — beacon
    // (lane, unchanged) + one bounded forced re-sort on any residual inversion.
    applyTranscriptMutation(ws, { kind: 'replace-authoritative' });
    applyTreeProjection(ws);
    seedInputHistoryFromMessages(ws);
    reconcileOutboxAgainstHistory(id);

    ws.renderPending = true;

    // Re-render only when visible. A large Memda replay must not monopolize
    // the browser while the user has already moved to an unrelated session.
    if (document.getElementById('memda-session-' + id) && isMemdaSessionVisible(id)) {
      renderSession(id);
      restoreComposerState(id, composerSnapshot);
      ensurePendingThinking(id);
      if (liveTurn && liveTurn.currentAssistant) {
        refreshLiveActivity(document.getElementById('memda-messages-' + id), id, ws);
      }
      completePendingPromptJump(id, ws);
      if (ws._pendingJumpToPresent) {
        ws._pendingJumpToPresent = false;
        var presentArea = document.getElementById('memda-messages-' + id);
        if (presentArea) scrollMemdaToPresent(ws, presentArea);
      }
    }
    updatePromptNav(id);
    refreshCanonicalProjections(id);
    advanceHistoryReconciliation(id, ws);
    recordHistoryLifecycleTelemetry(id, ws, lifecycleDecision);
  }

  var historyTestInjector = null;
  function injectHistoryForTest(msg) {
    if (!historyTestInjector) historyTestInjector = sessionRuntimeHelpers().createHistoryTestInjector({
      getState: getState,
      registerHistoryTransportOperation: registerHistoryTransportOperation,
      handleHistory: handleHistory,
    });
    return historyTestInjector(msg);
  }

  // (fix): the server's durable session_message_rows store advanced (a
  // submit-time user-row append, or the turn-close full sync) and pushed `conversation-updated`.
  // Before this handler existed, only the Conv-tab view (stream-view.js _kickConversationCatchUp)
  // reacted to that push — a Memda session view that was subscribed but not actively streaming
  // never picked up rows the server already had. Refetch only when we're actually behind (the
  // pushed rowCount/timestamp is ahead of what we last saw) and not already loading/streaming, so
  // this can never loop or fight a live turn.
  function handleConversationUpdated(msg) {
    var id = msg && (msg.ctmSessionId || msg.sourceId);
    if (!id) return;
    var session = state.sessions.get(id);
    if (!session || session.meta?.type !== 'memda') return;
    var ws = getState(id);
    if (!ws) return;
    // A history request is already in flight — it will pick up these same rows.
    if (ws.historyStatus === 'loading') return;
    var pushedRowCount = Number(msg.rowCount || 0) || 0;
    var pushedTimestamp = String(msg.rowMaxTimestamp || '');
    var pushedProjectionEpoch = Math.max(0, Number(msg.projectionEpoch) || 0);
    var knownRowCount = Number(ws._conversationUpdatedRowCount || ws._durableHistoryWatermark || 0) || 0;
    var knownTimestamp = String(ws._conversationUpdatedRowTimestamp || '');
    // A projection change over a store that is empty on both sides -- the server reports no durable
    // row and this client has never held one -- has nothing to re-project. The jsonl watcher's
    // memda-file-new import of a just-created session pushes exactly that (an empty projection
    // announced with no rows on either side, momentarily after creation; the watcher's first scan is
    // silent, so not every session gets it). The forced replace
    // it triggered could only answer total 0, and it wiped a live Web surface the server never had
    // (the render spec's synthetic turns). A push that carries rows, or reaches a client that holds
    // durable rows, is still judged by `ahead` below.
    if (pushedRowCount === 0 && !pushedTimestamp && knownRowCount === 0) return;
    var ahead = pushedRowCount > knownRowCount
      || (!!pushedTimestamp && pushedTimestamp !== knownTimestamp && pushedRowCount >= knownRowCount)
      || msg.projectionChanged === true;
    if (!ahead) return;
    var now = Date.now();
    if (now - Number(ws._lastConversationUpdatePollAt || 0) < MEMDA_CONVERSATION_UPDATE_MIN_MS) return;
    ws._lastConversationUpdatePollAt = now;
    ws._conversationUpdatedRowCount = pushedRowCount;
    ws._conversationUpdatedRowTimestamp = pushedTimestamp;
    if (pushedProjectionEpoch > 0) ws._conversationUpdatedProjectionEpoch = pushedProjectionEpoch;
    requestHistory(id, 'conversation-updated', { force: true });
  }

  function handleMemdaTurnTerminal(msg) {
    var id = msg && msg.id;
    if (!id) return;
    var session = state.sessions.get(id);
    if (!session || session.meta?.type !== 'memda') return;
    var ws = getState(id);
    setMemdaGenerating(id, ws, false);
    session.needsAttach = true;
    session._memdaHistoryRequested = false;
    if (memdaSessionIsActive(id)) {
      requestHistory(id, 'memda-turn-terminal-broadcast', { force: true });
    }
  }

  function handleContentGenerationChanged(msg) {
    var id = msg && (msg.id || msg.sessionId || msg.ctmSessionId);
    if (!id) return;
    var ws = getState(id);
    var session = state.sessions.get(id);
    if (!ws || !session) return;
    var messagesArea = document.getElementById('memda-messages-' + id);
    var generationScroll = captureMemdaRenderScroll(messagesArea);
    ws._historyGenerationScrollRestore = generationScroll && !generationScroll.near
      ? generationScroll : null;
    ws._historyGenerationScrollRender = null;
    ensureHistoryOperationController(id, ws).beginContentEpoch(
      msg.reason || 'conversation-content-generation'
    );
    ws.messages = [];
    ws.auditMessages = [];
    ws._durableHistoryRows = [];
    ws.activeBranchMessages = [];
    ws.promptEntries = [];
    ws.messageCount = 0;
    ws.promptCount = 0;
    ws._branchTree = null;
    ws._canonicalTurnsById = Object.create(null);
    ws._canonicalTurnsBySource = Object.create(null);
    ws._canonicalAttemptsByTurn = Object.create(null);
    ws._selectedCanonicalAttemptByTurn = Object.create(null);
    ws.canonicalConversation = null;
    ws.canonicalLineage = null;
    ws.activityMessages = [];
    ws.contextMessages = [];
    ws.diagnosticContextMessages = [];
    ws.lineageMessages = [];
    ws._canonicalProjectionEpoch = Number(ws._canonicalProjectionEpoch || 0) + 1;
    ws._canonicalProjectionLoaded = false;
    ws._canonicalProjectionLoading = false;
    ws._canonicalDiagnosticsEpoch = Number(ws._canonicalDiagnosticsEpoch || 0) + 1;
    ws._canonicalDiagnosticsLoaded = false;
    ws._canonicalDiagnosticsPromise = null;
    ws._canonicalDiagnosticsResource = {
      status: 'idle',
      epoch: ws._canonicalDiagnosticsEpoch,
      error: '',
      promise: null,
    };
    ws._tombstonedSourceIds = Object.create(null);
    ws.promptPurgeUiEpoch = Number(ws.promptPurgeUiEpoch || 0) + 1;
    ws.promptPurgeUi = Object.create(null);
    ws._histOlderCursor = null;
    ws._histHasOlder = false;
    ws._historyProjectionEpoch = 0;
    ws._historyOrderingEpoch = 0;
    ws.historyLifecycle = createHistoryLifecycle(id);
    ws.historyStatus = 'idle';
    session._memdaHistoryLoaded = false;
    session._memdaHistoryLoading = false;
    session._memdaHistoryRequested = false;
    rerenderMemdaSessionPreservingComposer(id);
    if (ws.detailsOpen) loadCanonicalDiagnostics(id);
    requestHistory(id, msg.reason || 'conversation-content-generation', { force: true, noCache: true });
    if (msg.reason === 'prompt-purged') announcePromptPurgeStatus('Prompt family deleted everywhere.');
  }

  function handleTranscriptAppend(msg) {
    var id = msg && (msg.id || msg.sessionId);
    if (!id) return;
    var session = state.sessions.get(id);
    if (!session || session.meta?.type !== 'memda') return;

    var recordType = String(msg.recordType || '').toLowerCase();
    var partType = String(msg.partType || '').toLowerCase();
    // a turn ending in a bare memda_part carries
    // recordType 'memda_part' (see server.js's _recordMemdaTranscriptAppend emitter),
    // not 'user'/'assistant' — it would otherwise hit the `!role` early-out below and
    // never trigger a refetch. A failed turn's terminal state could
    // go unrendered because nothing forced the client to go re-read it. Force the
    // refetch for a visible session (requestHistory's force:true bypasses the
    // _memdaHistoryRequested guard on purpose); for an inactive tab, clear the guard
    // (mirroring the user/assistant branch below) so its next activation's own
    // non-forced request isn't short-circuited by a stale flag.
    if (partType === 'turn_terminal') {
      var wsForTerminal = getState(id);
      if (wsForTerminal) noteMemdaAppliedEvent(wsForTerminal, 'transcript');
      session.needsAttach = true;
      session._memdaHistoryRequested = false;
      if (memdaSessionIsActive(id)) {
        requestHistory(id, 'memda-turn-terminal-append', { force: true });
      }
      return;
    }
    var role = recordType === 'user' ? 'user' : recordType === 'assistant' ? 'assistant' : '';
    if (!role) return;

    var ws = getState(id);
    if (!ws) return;
    noteMemdaAppliedEvent(ws, 'transcript');
    if (recentlyDeliveredLiveRole(ws, role)) return;

    session.needsAttach = true;
    session._memdaHistoryRequested = false;
    if (!memdaSessionIsActive(id)) return;

    if (role === 'user') {
      setMemdaGenerating(id, ws, true);
      updateSendButton(id, true);
    } else if (role === 'assistant') {
      setMemdaGenerating(id, ws, false);
      updateSendButton(id, false);
    }
    scheduleTranscriptAttach(id, 'memda-transcript-append:' + role);
  }

  // ---------- handleError ----------
  function formatMemdaError(error) {
    var text = String(error || 'An error occurred');
    var jsonStart = text.indexOf('{');
    if (jsonStart >= 0) {
      try {
        var parsed = JSON.parse(text.slice(jsonStart));
        var msg = parsed && parsed.error && (parsed.error.message || parsed.error);
        if (msg) return msg;
      } catch (_) {}
    }
    return text;
  }

  function normalizeProviderIssue(source) {
    if (!source || typeof source !== 'object') return null;
    var issue = source.providerError || source.provider_error || source;
    if (!issue || typeof issue !== 'object') return null;
    if (!issue.title && !issue.rawMessage && !issue.userMessage && issue.code !== 'AI_PROVIDER_ERROR') return null;
    return {
      title: issue.title || 'AI provider failed',
      message: issue.userMessage || issue.message || source.message || source.error || 'Memda could not get a response from the configured AI provider.',
      rawMessage: issue.rawMessage || '',
      provider: issue.provider || '',
      providerId: issue.providerId || issue.provider_id || '',
      registryId: issue.registryId || issue.registry_id || '',
      routeLabel: issue.routeLabel || issue.route_label || '',
      connectionKind: issue.connectionKind || issue.connection_kind || '',
      model: issue.model || '',
      status: issue.status || '',
      retryAfter: issue.retryAfter || '',
      actionUrl: issue.actionUrl || issue.action_url || '/setup.html',
      actionLabel: issue.actionLabel || 'Open Setup'
    };
  }

  function appendProviderIssueNotice(notice, issue) {
    notice.className += ' provider';

    var title = document.createElement('div');
    title.className = 'memda-error-title';
    title.textContent = issue.title;
    notice.appendChild(title);

    var body = document.createElement('div');
    body.className = 'memda-error-body';
    body.textContent = issue.message;
    notice.appendChild(body);

    var detailLines = [];
    if (issue.status) detailLines.push('HTTP/status: ' + issue.status);
    if (issue.routeLabel) detailLines.push('Route: ' + issue.routeLabel);
    if (issue.providerId) detailLines.push('Provider ID: ' + issue.providerId);
    if (issue.registryId) detailLines.push('Registry ID: ' + issue.registryId);
    if (issue.connectionKind) detailLines.push('Connection: ' + issue.connectionKind);
    if (issue.provider) detailLines.push('Provider: ' + issue.provider);
    if (issue.model) detailLines.push('Model: ' + issue.model);
    if (issue.retryAfter) detailLines.push('Retry after: ' + issue.retryAfter);
    if (issue.rawMessage) detailLines.push('', issue.rawMessage);
    if (detailLines.length) {
      var details = document.createElement('details');
      details.className = 'memda-error-details';
      var summary = document.createElement('summary');
      summary.textContent = 'Provider details';
      details.appendChild(summary);
      var pre = document.createElement('pre');
      pre.textContent = detailLines.join('\n').trim();
      details.appendChild(pre);
      notice.appendChild(details);
    }

    if (issue.actionUrl && /^\/setup/.test(issue.actionUrl) && typeof navTo === 'function') {
      var actions = document.createElement('div');
      actions.className = 'memda-error-actions';
      var btn = document.createElement('button');
      btn.className = 'memda-session-action-btn primary';
      btn.textContent = issue.actionLabel || 'Open Setup';
      btn.onclick = function() { navTo('setup'); };
      actions.appendChild(btn);
      notice.appendChild(actions);
    }
  }

  // The failure notice is SESSION state, re-derived on every render.
  function renderTerminalFailureNotice(id, messagesArea, noticeState) {
    if (!messagesArea) return;
    var stale = messagesArea.querySelectorAll('.memda-error-notice');
    for (var i = 0; i < stale.length; i++) stale[i].remove();
    if (!noticeState) return;
    var notice = document.createElement('div');
    notice.className = 'memda-error-notice';
    if (noticeState.providerIssue) appendProviderIssueNotice(notice, noticeState.providerIssue);
    else notice.textContent = noticeState.errorText;
    (currentMemdaResponseHost(id) || messagesArea).appendChild(notice);
  }

  function handleError(msg) {
    var id = msg.id;
    var messagesArea = document.getElementById('memda-messages-' + id);
    var ws = getState(id);
    if (ws) noteMemdaAppliedEvent(ws, 'error');
    var errorText = formatMemdaError(msg.error);
    // The terminal failure notice is SESSION STATE (recorded even with no mounted view, so the
    // view's first render shows it); cleared by a new turn (setMemdaGenerating) or a success (handleResponse).
    var noticeState = {
      errorText: errorText,
      providerIssue: normalizeProviderIssue(msg.providerError ? { providerError: msg.providerError } : null),
    };
    if (ws) ws._terminalFailureNotice = noticeState;
    if (!messagesArea) {
      if (ws) {
        setMemdaGenerating(id, ws, false);
        ws._currentAssistant = null;
        requestHistory(id, 'error-without-mounted-view', { force: true });
      }
      return;
    }

    var wasNearBottom = isNearBottom(messagesArea);
    // Defensive: a server that attaches the terminal record onto this
    // 'error' message (rather than a separate turn_terminal part) still gets
    // the rich card instead of the legacy 2-bucket copy.
    var errorTerminal = msg.terminal || null;
    var appendedStoppedActivity = false;
    if (ws) {
      guardMemdaHistoryScrollDuringRender(ws);
      appendedStoppedActivity = appendStoppedTurnActivity(ws, 'error', errorText, msg.timestamp || Date.now(), errorTerminal, id);
      setMemdaGenerating(id, ws, false);
      ws._currentAssistant = null;
    }

    removeThinking(messagesArea);
    removeLiveProgressCards(messagesArea);
    if (appendedStoppedActivity) rerenderMemdaMessages(id, { wasNearBottom: wasNearBottom });
    else if (ws) releaseMemdaHistoryScrollGuard(ws);

    renderTerminalFailureNotice(id, messagesArea, noticeState);
    scrollToBottom(messagesArea, { force: wasNearBottom });
    updateSendButton(id, false);
    renderWorkBar(id);
    _updateMemdaInterruptedBanner(id);
    renderQueuePreview(id);
    notifyMemdaTerminalIfEligible(id, ws, errorTerminal || { stopReason: 'error' });
    focusInput(id);
  }

  // ---------- model picker ----------
  function invalidateMemdaModelCache() {
    _memdaModelRegistryCache = null;
    _memdaModelRegistryLoaded = false;
    _memdaModelAvailabilityMeta = null;
    _memdaModelRegistryFailedAt = 0;
  }

  // Speculative warm-up (hover/focus on a model chip). Unlike an explicit open
  // or Retry, it backs off after a failure so a broken catalog doesn't turn
  // every pointer pass over the composer into another doomed request.
  function warmMemdaModelRegistry() {
    if (_memdaModelRegistryLoaded) return;
    if (_memdaModelRegistryFailedAt && (Date.now() - _memdaModelRegistryFailedAt) < 30000) return;
    loadMemdaModels();
  }

  function loadMemdaModels() {
    if (_memdaModelRegistryLoaded && Array.isArray(_memdaModelRegistryCache)) {
      return Promise.resolve(_memdaModelRegistryCache);
    }
    if (_memdaModelRegistryPromise) return _memdaModelRegistryPromise;
    _memdaModelRegistryPromise = fetchAllModelPages('/api/models/coding-catalog', { restartOnInvalidToken: true })
      .then(function(res) { return { data: res.first, rows: res.items }; }, function(err) {
        if (!err || err.status !== 404) throw err;
        return fetch('/api/models/coding-availability', { cache: 'no-store' }).then(function(r) {
          if (!r.ok) {
            // Surface the server's own reason (e.g. memda_unavailable) instead of a bare status.
            return r.json().then(function(body) {
              var detail = body && (body.error || body.code);
              throw new Error(detail ? String(detail) : 'HTTP ' + r.status);
            }, function() { throw new Error('HTTP ' + r.status); });
          }
          return r.json();
        }).then(function(data) {
          if (data && data.error) throw new Error(data.error);
          return { data: data, rows: Array.isArray(data) ? data : (Array.isArray(data?.models) ? data.models : []) };
        });
      })
      .then(function(loaded) {
        var data = loaded.data;
        var rows = loaded.rows;
        _memdaModelAvailabilityMeta = {
          source: data?.source || 'catalog',
          generatedAt: data?.generated_at || '',
          providers: Array.isArray(data?.providers) ? data.providers : [],
          counts: data?.counts || null,
          error: null
        };
        _memdaModelRegistryCache = dedupeVisibleModels(normalizeMemdaModels(rows));
        _memdaModelRegistryLoaded = true;
        return _memdaModelRegistryCache;
      })
      .catch(function(err) {
        invalidateMemdaModelCache();
        _memdaModelAvailabilityMeta = {
          source: 'catalog',
          generatedAt: '',
          providers: [],
          counts: null,
          error: err && err.message ? err.message : String(err || 'Failed to load models')
        };
        _memdaModelRegistryFailedAt = Date.now();
        return [];
      })
      .finally(function() {
        _memdaModelRegistryPromise = null;
      });
    return _memdaModelRegistryPromise;
  }

  function providerLabel(provider) {
    var key = (provider || '').toLowerCase();
    if (key === 'anthropic') return 'Claude';
    if (key === 'openai') return 'OpenAI';
    if (key === 'google') return 'Gemini';
    if (key === 'deepseek') return 'DeepSeek';
    if (key === 'moonshot') return 'Kimi';
    if (key === 'ollama') return 'Ollama';
    if (key === 'mlx') return 'MLX';
    return provider || 'Provider';
  }

  function stripModelAlias(label) {
    return String(label || '')
      .replace(/@(default|latest|\d{6,8})\b/gi, '')
      .replace(/[-_](default|latest)$/i, '')
      .replace(/[-_]v\d+:\d+$/i, '')
      .replace(/[-_](20\d{6}|20\d{2}-\d{2}-\d{2})$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  var MEMDA_PROVIDER_ALIASES = {
    anthropic: 'anthropic',
    claude: 'anthropic',
    openai: 'openai',
    'open-ai': 'openai',
    google: 'google',
    gemini: 'google',
    deepseek: 'deepseek',
    moonshot: 'moonshot',
    kimi: 'moonshot',
    zai: 'zai',
    'z-ai': 'zai',
    zhipu: 'zai',
    'zhipu-ai': 'zai',
    ollama: 'ollama',
    mlx: 'mlx'
  };

  function normalizeProviderTypeToken(value) {
    var key = String(value || '')
      .trim()
      .replace(/^@/, '')
      .toLowerCase()
      .replace(/[_\s]+/g, '-');
    return MEMDA_PROVIDER_ALIASES[key] || key;
  }

  function supportedMemdaProvider(provider) {
    return /^(anthropic|openai|google|deepseek|moonshot|zai|ollama|mlx)$/.test(String(provider || '').toLowerCase());
  }

  // Identity a pair of helpers used to hand-roll a
  // per-vendor model-id grammar client-side, forcing one family's ids to
  // one provider type by name-prefix sniffing, purely to GUESS a provider
  // type the server already knows and sends as `provider_type` / `m.provider`
  // on every row. That guess is deleted: the provider type is read straight
  // off the row (normalizeProviderTypeToken handles only provider NAME
  // aliasing -- never a model id). What remains here is generic,
  // vendor-blind decoration stripping (`@default`, `@latest`, a bare date, a
  // bedrock `-v1:0` tag) -- it names no model family and is not identity
  // parsing.
  function normalizeSessionModelId(modelId) {
    var id = String(modelId || '').trim().replace(/^["']|["']$/g, '').replace(/^@[^/]+\//, '').replace(/^~/, '').trim();
    id = id
      .replace(/@(default|latest|20\d{6})$/i, '')
      .replace(/[-_](default|latest)$/i, '')
      .replace(/[-_]v\d+:\d+$/i, '');
    return id.replace(/[-_](20\d{6}|20\d{2}-\d{2}-\d{2})$/i, '');
  }

  // Identity displayNameFromModelId used to special-case
  // claude-/gpt-/deepseek-/gemini-/kimi- ids by regex. display_name is now
  // authoritative from the row (identity feed / the registry's own
  // `display_name` column) -- this is only the fallback for a row that
  // supplies neither, and it is vendor-blind title-casing, never id parsing.
  function displayNameFromModelId(modelId) {
    return titleWords(String(modelId || '').trim());
  }

  function titleWords(value) {
    return String(value || '').split(/[-_\s]+/).filter(Boolean).map(titleToken).join(' ');
  }

  function titleToken(value) {
    var token = String(value || '');
    if (/^[a-z]+\d+(?:\.\d+)?$/i.test(token) || /^v\d+/i.test(token)) return token.toUpperCase();
    return token.slice(0, 1).toUpperCase() + token.slice(1);
  }

  // Identity dedupe by identity_id when the row carries
  // one (identity feed / an enriched catalog row); a row with no
  // identity yet falls back to provider|modelId, both now read straight off
  // the row rather than re-derived by a client-side model-id regex.
  function modelDedupeKey(item) {
    if (!item) return '';
    if (item.identityId) return item.identityId;
    var provider = normalizeProviderTypeToken(item.provider || '');
    var modelId = normalizeSessionModelId(item.modelId || item.id || '');
    return (provider || item.provider || '') + '|' + modelId;
  }

  function isLegacyModel(m) {
    return /@\d{6,8}\b/.test(String(m.display_name || '')) || /@\d{6,8}\b/.test(String(m.id || ''));
  }

  function normalizeMemdaModels(models) {
    var enabled = [];
    for (var i = 0; i < models.length; i++) {
      var m = models[i];
      if (!m || m.enabled === 0 || m.enabled === false) continue;
      if (m.selectable === false) continue;
      if (m.selectable === undefined && (m.available === false || m.coding_capable === false)) continue;
      var rawModelId = m.model_id || m.modelId || m.id;
      // Identity provider comes straight off the row --
      // the server already knows it (`provider_type`), never re-derived
      // from the model id text.
      var provider = normalizeProviderTypeToken(m.provider_type || m.provider || '');
      var identityId = m.identity_id || m.identityId || '';
      var label = String(m.display_name || m.model_id || m.id || '').trim();
      if (!label) continue;
      var modelId = normalizeSessionModelId(rawModelId);
      if (/^@/.test(label) || label === String(rawModelId || '')) label = displayNameFromModelId(modelId);
      var catalogId = m.catalog_id || m.catalogId || identityId || ((provider || 'provider') + '|' + modelId);
      // route_count is authoritative: the catalog caps how many route objects it
      // ships (payload budget), so routes.length under-reports the real fan-out.
      var routeCount = Number(m.route_count || m.routeCount || 0);
      if (!isFinite(routeCount) || routeCount < 1) routeCount = Array.isArray(m.routes) ? m.routes.length : 1;
      if (!isFinite(routeCount) || routeCount < 1) routeCount = 1;
      var routeText = '';
      if (Array.isArray(m.routes)) {
        routeText = m.routes.map(function(route) {
          if (!route) return '';
          return [
            route.model_id || route.modelId || '',
            route.provider_name || route.providerName || '',
            route.provider_id || route.providerId || '',
            route.connection_kind || route.connectionKind || '',
          ].join(' ');
        }).join(' ');
      }
      var dedupeKey = identityId || ((provider || 'provider') + '|' + modelId);
      enabled.push({
        id: catalogId,
        catalogId: catalogId,
        identityId: identityId,
        registryId: m.registry_id || m.registryId || '',
        preferredRegistryId: m.preferred_registry_id || m.preferredRegistryId || '',
        modelId: modelId,
        label: label,
        baseLabel: stripModelAlias(label) || displayNameFromModelId(modelId),
        provider: provider,
        providerId: m.provider_id || m.providerId || '',
        providerLabel: m.provider_name || providerLabel(provider),
        dedupeKey: dedupeKey,
        routeCount: routeCount,
        searchText: [routeText, rawModelId || '', m.display_name || '', m.displayName || ''].join(' '),
        capabilities: normalizeModelCapabilities(m.capabilities),
        source: m.source || 'live',
        availabilityState: m.availability_state || m.availabilityState || (m.live_available ? 'available' : 'configured'),
        liveAvailable: m.live_available === true || m.source === 'live' || m.source === 'live+registry',
        routeMode: m.route_mode || m.routeMode || 'policy',
        routeLabel: m.route_label || m.routeLabel || '',
        routePolicy: m.route_policy || m.routePolicy || '',
        routeProviderId: m.route_provider_id || m.routeProviderId || '',
        routeProviderName: m.route_provider_name || m.routeProviderName || '',
        routeConnectionKind: m.route_connection_kind || m.routeConnectionKind || '',
        codingCapable: m.coding_capable !== false,
        codingReason: m.coding_reason || '',
        speedTier: m.speed_tier || 3,
        reasoningControl: m.reasoning_control || m.reasoningControl || { mode: 'fixed', values: [], default_value: null, default_label: 'Model default' },
        cost: m.cost_per_1m_input,
        legacy: isLegacyModel(m)
      });
    }

    enabled.sort(function(a, b) {
      var providerCmp = providerSort(a.provider) - providerSort(b.provider);
      if (providerCmp) return providerCmp;
      if (a.legacy !== b.legacy) return a.legacy ? 1 : -1;
      return a.baseLabel.localeCompare(b.baseLabel);
    });
    return enabled;
  }

  // `tools_unverified` stays selectable; every other not-coding-capable reason stays blocked.
  function modelBlocksSelection(item) {
    return !!(item && item.codingCapable === false && item.codingReason !== 'tools_unverified');
  }

  function modelCodingTagText(item) {
    return item.codingReason === 'tools_unverified' ? 'tools unverified' : item.codingReason;
  }

  function modelCatalogCountLine(counts, shown) {
    var n = counts && counts.models !== undefined ? counts.models : shown;
    var hidden = Number(counts && counts.hidden_non_chat) || 0;
    return n + ' models' + (hidden > 0 ? ' \u00b7 ' + hidden + ' non-chat hidden' : '');
  }

  function normalizeModelCapabilities(capabilities) {
    if (Array.isArray(capabilities)) {
      return capabilities.map(function(cap) { return String(cap || '').toLowerCase(); }).filter(Boolean);
    }
    if (capabilities && typeof capabilities === 'object') {
      return Object.keys(capabilities).filter(function(key) { return capabilities[key]; }).map(function(key) { return key.toLowerCase(); });
    }
    if (typeof capabilities === 'string') {
      try { return normalizeModelCapabilities(JSON.parse(capabilities)); } catch (e) {}
      return capabilities.split(/[,\s]+/).map(function(cap) { return cap.toLowerCase(); }).filter(Boolean);
    }
    return [];
  }

  function hasModelCapability(item, capability) {
    return item && Array.isArray(item.capabilities) && item.capabilities.indexOf(capability) !== -1;
  }

  function dedupeVisibleModels(items) {
    var byKey = {};
    var keys = [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var key = item.dedupeKey || modelDedupeKey(item) || item.catalogId || ((item.provider || '') + '|' + item.modelId);
      var existing = byKey[key];
      if (!existing) {
        var copy = Object.assign({}, item);
        copy._collapsedRows = 1;
        byKey[key] = copy;
        keys.push(key);
        continue;
      }
      existing._collapsedRows = (existing._collapsedRows || 1) + 1;
      var keepIncoming = modelDedupeRank(item) < modelDedupeRank(existing);
      var preferred = keepIncoming ? Object.assign({}, item) : existing;
      preferred._collapsedRows = existing._collapsedRows;
      preferred.routeCount = Math.max(
        Number(existing.routeCount || 1) || 1,
        Number(item.routeCount || 1) || 1,
        preferred._collapsedRows || 1
      );
      preferred.searchText = [existing.searchText, item.searchText, item.label, item.modelId].filter(Boolean).join(' ');
      byKey[key] = preferred;
    }
    return keys.map(function(k) { return byKey[k]; });
  }

  function modelDedupeRank(item) {
    var rank = 0;
    if (!item) return 1000;
    if (!item.liveAvailable) rank += 100;
    if (item.availabilityState === 'route_issue') rank += 40;
    if (item.legacy) rank += 20;
    rank -= Math.min(10, Number(item.routeCount || 1) || 1);
    rank += providerSort(item.provider || '') / 100;
    return rank;
  }

  function providerSort(provider) {
    var order = { anthropic: 1, openai: 2, google: 3, deepseek: 4, moonshot: 5, zai: 6, ollama: 7, mlx: 8 };
    return order[(provider || '').toLowerCase()] || 20;
  }

  function modelScore(item, mode) {
    var text = (item.label + ' ' + item.modelId).toLowerCase();
    if (mode === 'coding') {
      if (hasModelCapability(item, 'code') && /sonnet|gpt-5|gemini.*pro|deepseek.*pro|kimi.*k2|coder/.test(text)) return 0;
      if (/sonnet|gpt-5|gpt-4o\b|gemini.*pro|deepseek.*pro|kimi.*k2/.test(text)) return 0;
      if (/opus/.test(text)) return 2;
      return 4;
    }
    if (mode === 'fast') {
      if (/flash|haiku|mini|fast/.test(text)) return 0;
      return 3;
    }
    return 5;
  }

  function pickRecommended(items, mode, predicate) {
    var matches = items.filter(predicate);
    if (!matches.length) return null;
    matches.sort(function(a, b) {
      var scoreCmp = modelScore(a, mode) - modelScore(b, mode);
      if (scoreCmp) return scoreCmp;
      return providerSort(a.provider) - providerSort(b.provider);
    });
    return matches[0];
  }

  function createModelPickerButton(id, placement) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'memda-model-picker-btn ' + placement;
    btn.title = 'Choose Memda model';
    btn.dataset.sessionId = id;
    btn.onclick = function(e) {
      e.stopPropagation();
      openMemdaModelPicker(id, btn);
    };
    // Warm the catalog on intent (hover/focus) so the popover opens against a
    // resolved cache instead of an empty list plus a round trip. loadMemdaModels
    // is memoized, so repeated hovers cost nothing.
    btn.addEventListener('pointerenter', warmMemdaModelRegistry);
    btn.addEventListener('focus', warmMemdaModelRegistry);
    updateModelButton(btn, getState(id));
    return btn;
  }

  function currentModelLabel(ws) {
    if (!ws || !ws.selectedModel) {
      // Keep the long-standing lower-case "auto" token used by restored
      // sessions and automation while still distinguishing routing modes.
      return smartRoutingOption(ws && ws.smartRoutingMode).shortLabel.replace(/^Auto/, 'auto');
    }
    if (ws.selectedModelLabel) return ws.selectedModelLabel;
    var item = findModelItem(ws.selectedModel) || findModelItem(ws.selectedModelRegistryId || '');
    return item ? item.baseLabel : ws.selectedModel.split(':').pop();
  }

  function currentModelProvider(ws) {
    if (!ws || !ws.selectedModel) return smartRoutingOption(ws && ws.smartRoutingMode).providerLabel;
    if (ws.selectedModelProvider) return ws.selectedModelProvider;
    var item = findModelItem(ws.selectedModel) || findModelItem(ws.selectedModelRegistryId || '');
    return item ? item.providerLabel : 'Pinned';
  }

  // Short, CTM-consistent model label for the header chip. Trims a leading
  // provider word ("Claude Opus 4.8" -> "Opus 4.8") so the Memda chip reads the
  // same way as the Claude/Codex `.model-switch-chip` (which uses getShortModelName).
  function currentModelShortLabel(ws) {
    if (!ws || !ws.selectedModel) return smartRoutingOption(ws && ws.smartRoutingMode).shortLabel;
    var label = currentModelLabel(ws);
    if (!label) return '';
    // When the registry cache isn't loaded the label can be a raw model id
    // ("claude-opus-4-8" / "anthropic:claude-opus-4-8"). Prettify it the same way
    // CTM's chip does (-> "Opus 4.8") so the two headers read identically.
    if (/[:\-]/.test(label) && !/\s/.test(label) && typeof _prettyModelNameFromId === 'function') {
      var pretty = _prettyModelNameFromId(label);
      if (pretty) label = pretty;
    }
    var trimmed = label.replace(
      /^(claude|anthropic|openai|google|gemini|deepseek|moonshot|kimi|z\.?ai|glm|qwen|mistral|llama|meta)\s+/i,
      ''
    ).trim();
    return trimmed || label;
  }

  function currentSessionTokens(id) {
    try {
      var session = state.sessions.get(id);
      return session && session.meta ? session.meta.tokens : null;
    } catch (_) {
      return null;
    }
  }

  function updateModelButton(btn, ws) {
    while (btn.firstChild) btn.removeChild(btn.firstChild);
    var id = btn.dataset.sessionId || '';
    // Keep provider identity distinct from the shortened model label. This is
    // part of Memda's model-picker contract and supplies assistive context for
    // compact labels such as "Opus 4.8".
    var provider = document.createElement('span');
    provider.className = 'memda-model-picker-provider';
    provider.textContent = currentModelProvider(ws);
    btn.appendChild(provider);
    // CTM-consistent chip: "<glyph> <short model> \u00b7 <tokens> \u00b7 <ctx%>  \u2304".
    // Mirrors the Claude/Codex `.model-switch-chip` (glyph + short name + dim
    // token badge) instead of the old "CLAUDE  Claude Opus 4.8  22k" form.
    var glyph = '';
    if (typeof _modelProviderGlyph === 'function') {
      glyph = _modelProviderGlyph(ws && ws.selectedModel, currentModelProvider(ws)) || '';
    }
    var label = document.createElement('span');
    label.className = 'memda-model-picker-label';
    // The provider has its own compact element, but the full model label stays
    // intact for compatibility with Memda's picker, restored raw model ids,
    // and users who depend on seeing the provider-native name.
    label.textContent = glyph + currentModelLabel(ws);
    btn.appendChild(label);
    var tokens = currentSessionTokens(id);
    var tokenHost = document.createElement('span');
    tokenHost.className = 'memda-model-picker-token';
    if (window.CTMModelTokenBadge && typeof window.CTMModelTokenBadge.render === 'function') {
      // prefix ' \u00b7 ' so the chip reads "Opus 4.8 \u00b7 22k \u00b7 3%" exactly like CTM.
      window.CTMModelTokenBadge.render(tokenHost, tokens, {
        prefix: ' \u00b7 ',
        className: 'memda-model-token-badge',
      });
    }
    if (tokenHost.firstChild) btn.appendChild(tokenHost);
    var arrow = document.createElement('span');
    arrow.className = 'memda-model-picker-arrow';
    arrow.textContent = '\u2304';
    btn.appendChild(arrow);
    var suffix = '';
    if (window.CTMModelTokenBadge && typeof window.CTMModelTokenBadge.titleSuffix === 'function') {
      suffix = window.CTMModelTokenBadge.titleSuffix(tokens, ws && ws.selectedModel, ws && ws.selectedModelProviderType);
    }
    // Keep the full provider + model name available on hover (the chip itself is short).
    var option = !ws || !ws.selectedModel ? smartRoutingOption(ws && ws.smartRoutingMode) : null;
    var optionNote = option && option.statusLabel ? ' (' + option.statusLabel + ': ' + option.description + ')' : '';
    btn.title = currentModelProvider(ws) + ' \u00b7 ' + currentModelLabel(ws) + optionNote + ' \u2014 click to choose Memda model' + suffix;
  }

  function syncMemdaModelButtons(id) {
    var ws = getState(id);
    var container = document.getElementById('memda-session-' + id);
    if (!ws) return;
    var buttons = [];
    if (container) {
      var localButtons = container.querySelectorAll('.memda-model-picker-btn');
      for (var i = 0; i < localButtons.length; i++) buttons.push(localButtons[i]);
    }
    var allButtons = document.querySelectorAll('.memda-model-picker-btn');
    for (var j = 0; j < allButtons.length; j++) {
      if ((allButtons[j].dataset.sessionId || '') !== id) continue;
      if (buttons.indexOf(allButtons[j]) === -1) buttons.push(allButtons[j]);
    }
    for (var k = 0; k < buttons.length; k++) updateModelButton(buttons[k], ws);
    _updateMemdaCompactBanner(id);
  }

  function findModelItem(modelId) {
    if (!_memdaModelRegistryCache || !modelId) return null;
    var id = String(modelId);
    for (var i = 0; i < _memdaModelRegistryCache.length; i++) {
      var item = _memdaModelRegistryCache[i];
      if (item.id === id || item.catalogId === id || item.modelId === id || item.registryId === id || item.preferredRegistryId === id) return item;
    }
    return null;
  }

  // ---------- model picker: apply (WS 'model-change' + local state) ----------
  // The picker UI is public/js/model-picker.js (CtmModelPicker); this file only
  // supplies the Memda rows, the detail pane and the apply semantics.
  // Apply is confirmed by the server: 'model-change' carries a client_request_id and the
  // server answers 'model-change-result' (ok / error) once the preference is persisted.
  // ws / session.meta change only after an ok verdict, so a refused change leaves nothing behind.
  var MODEL_CHANGE_RESULT_TIMEOUT_MS = 10000;
  var _modelChangeWaiters = {};
  var _modelChangeSeq = 0;

  function requestModelChange(transport) {
    return new Promise(function(resolve) {
      if (typeof send !== 'function') {
        resolve({ ok: false, message: 'Not connected to CTM, so the model was not changed. Try again once it reconnects.' });
        return;
      }
      var requestId = 'mc-' + Date.now().toString(36) + '-' + (++_modelChangeSeq);
      var timer = setTimeout(function() {
        delete _modelChangeWaiters[requestId];
        resolve({ ok: false, message: 'Memda did not confirm the change. Try again.' });
      }, MODEL_CHANGE_RESULT_TIMEOUT_MS);
      _modelChangeWaiters[requestId] = { resolve: resolve, timer: timer };
      transport.client_request_id = requestId;
      if (send(transport) === false) {
        clearTimeout(timer);
        delete _modelChangeWaiters[requestId];
        resolve({ ok: false, message: 'Not connected to CTM, so the model was not changed. Try again once it reconnects.' });
      }
    });
  }

  function handleModelChangeResult(msg) {
    var waiter = msg && _modelChangeWaiters[msg.client_request_id];
    if (!waiter) return;
    clearTimeout(waiter.timer);
    delete _modelChangeWaiters[msg.client_request_id];
    waiter.resolve(msg.ok === true ? { ok: true } : { ok: false, message: msg.error || 'Memda could not save the model change.' });
  }

  // Resolves {ok, message?, composerSnapshot?}; applyLocal runs only after an ok verdict.
  function commitMemdaModelSelection(id, transport, applyLocal, options) {
    if (!getState(id)) return Promise.resolve({ ok: false, message: 'This session is no longer open.' });
    var composerSnapshot = captureComposerState(id);
    var verdict;
    if (options && typeof options.onSelect === 'function') {
      options.onSelect({ modelId: transport.model_id || '', transport: transport });
      verdict = Promise.resolve({ ok: true });
    } else {
      verdict = requestModelChange(transport);
    }
    return verdict.then(function(result) {
      if (!result.ok) return result;
      var ws = getState(id);
      if (!ws) return { ok: false, message: 'This session is no longer open.' };
      applyLocal(ws);
      syncMemdaModelButtons(id);
      return { ok: true, composerSnapshot: composerSnapshot };
    });
  }

  function setSelectedAutoRouting(id, mode, options) {
    var opts = options || {};
    var current = getState(id);
    if (!current) return Promise.resolve({ ok: false, message: 'This session is no longer open.' });
    var routeMode = normalizeSmartRoutingMode(mode || current.smartRoutingMode);
    var agentType = opts.agentType !== undefined ? normalizeSmartRoutingAgent(opts.agentType) : (current.smartRoutingAgentType || '');
    var transport = {
      type: 'model-change',
      id: id,
      agent_type: 'memda',
      model_id: '',
      model_provider: '',
      model_registry_id: '',
      model_provider_id: '',
      model_route_mode: 'auto',
      scope: 'session',
      pinned: false,
      reasoning_effort: null,
      smartRouting: { enabled: true, mode: routeMode, routeMode: routeMode, agentType: agentType, source: 'model-picker' }
    };
    return commitMemdaModelSelection(id, transport, function(ws) {
      ws.selectedModel = '';
      ws.selectedModelRegistryId = '';
      ws.selectedModelLabel = '';
      ws.selectedModelProviderType = '';
      ws.selectedModelProvider = '';
      ws.selectedReasoningEffort = null;
      ws.smartRoutingMode = routeMode;
      ws.smartRoutingAgentType = agentType;
      ws._modelManual = false;
      var session = state.sessions && state.sessions.get ? state.sessions.get(id) : null;
      if (session && session.meta) {
        delete session.meta.model_id;
        delete session.meta.model_provider;
        delete session.meta.model_registry_id;
        delete session.meta.model_provider_id;
        session.meta.model_pinned = false;
        session.meta.smart_routing_mode = routeMode;
        session.meta.smartRoutingMode = routeMode;
        session.meta.smart_routing_agent_filter = agentType;
        session.meta.smartRoutingAgentFilter = agentType;
      }
      saveSmartRoutingPrefs(ws);
    }, opts);
  }

  function setSelectedModel(id, item, reasoningEffort, options) {
    if (!item) return setSelectedAutoRouting(id, 'models', options);
    var transport = {
      type: 'model-change',
      id: id,
      agent_type: 'memda',
      model_id: item.modelId,
      model_provider: item.provider,
      model_registry_id: item.routeMode === 'exact' ? (item.registryId || item.preferredRegistryId || '') : '',
      model_provider_id: '',
      model_route_mode: item.routeMode || 'policy',
      scope: 'session',
      pinned: true,
      reasoning_effort: reasoningEffort || null
    };
    return commitMemdaModelSelection(id, transport, function(ws) {
      ws.selectedModel = item.modelId;
      ws.selectedModelRegistryId = item.id;
      ws.selectedModelLabel = item.baseLabel;
      ws.selectedModelProviderType = item.provider;
      ws.selectedModelProvider = item.providerLabel;
      ws.selectedReasoningEffort = reasoningEffort || null;
      ws._modelManual = true;
    }, options || {});
  }

  function smartRoutingPayloadForMessage(ws) {
    if (!ws || ws.selectedModel) return undefined;
    return {
      enabled: true,
      mode: normalizeSmartRoutingMode(ws.smartRoutingMode),
      routeMode: normalizeSmartRoutingMode(ws.smartRoutingMode),
      agentType: normalizeSmartRoutingAgent(ws.smartRoutingAgentType),
      source: 'memda-session-composer'
    };
  }

  // The Memda picker is one CtmModelPicker tab. Rows, badges, the detail pane and Apply
  // keep the long-standing behaviour; the popover shell, keyboard model and ARIA live in
  // public/js/model-picker.js.
  function openMemdaModelPicker(id, anchor, onSelect) {
    var ws = getState(id);
    var models = _memdaModelRegistryLoaded ? (_memdaModelRegistryCache || []) : [];
    var warmAtOpen = _memdaModelRegistryLoaded;
    var firstBuild = true;
    var draftTouched = false;
    var appliedComposerSnapshot = null;

    function draftFromSession(warm) {
      var item = ws && ws.selectedModel ? (findModelItem(ws.selectedModel) || findModelItem(ws.selectedModelRegistryId || '')) : null;
      if (item) {
        var control = item.reasoningControl || null;
        var effort = ws.selectedReasoningEffort || (warm && control && control.coding_default_value) || null;
        var allowed = effort && (control && control.values || []).some(function(option) { return option.value === effort; });
        return { kind: 'model', item: item, effort: allowed ? effort : (warm && control && control.coding_default_value || null) };
      }
      return { kind: 'auto', mode: normalizeSmartRoutingMode(ws && ws.smartRoutingMode), agentType: normalizeSmartRoutingAgent(ws && ws.smartRoutingAgentType), effort: null };
    }
    var draft = draftFromSession(warmAtOpen);

    function isDraftModel(item) {
      if (draft.kind !== 'model' || !draft.item || !item) return false;
      return item.id === draft.item.modelId || item.modelId === draft.item.modelId || item.id === draft.item.id;
    }

    function modelRow(item, kind) {
      var blocked = modelBlocksSelection(item);
      var badges = [{ text: item.providerLabel, tone: 'maker' }];
      if (kind) badges.push({ text: kind, tone: 'kind' });
      if (item.legacy) badges.push({ text: 'Versioned', tone: 'gateway' });
      if (item.routeConnectionKind) badges.push({ text: item.routeConnectionKind === 'portkey' ? 'Portkey' : item.routeConnectionKind.replace(/_/g, ' '), tone: 'gateway' });
      if (Number(item.routeCount || 0) > 1) badges.push({ text: item.routeCount + ' routes', tone: 'count', title: 'Provider aliases collapsed into this model' });
      if (item.availabilityState === 'route_issue') badges.push({ text: 'Route issue', tone: 'warn' });
      if (item.liveAvailable) badges.push({ text: 'Live', tone: 'ok' });
      if (item.codingReason && item.codingCapable === false) badges.push({ text: modelCodingTagText(item), className: blocked ? 'blocked' : '' });
      return {
        key: 'm:' + item.id,
        label: item.legacy ? item.label : item.baseLabel,
        badges: badges,
        disabled: blocked ? { reason: item.codingReason || '' } : undefined,
        current: isDraftModel(item),
        // The row carries
        // the fields as its OWN `search` string and nothing else — js/model-picker.js rowFields hands
        // a row with `search` to CtmModelSearch.filterGroups as `[row.label, row.search]`, so
        // the display name is primary and these are the secondary hits, scored by the one shared
        // matcher (fold version spellings). No private substring test lives on this side.
        search: [item.baseLabel || item.label, item.modelId, item.providerLabel, item.routeLabel, item.routeProviderName, item.identityId, item.searchText].concat(item.capabilities || []).filter(Boolean).join(' '),
        data: { kind: 'model', item: item }
      };
    }

    function agentFilterBar(ctl) {
      var wrap = document.createElement('div');
      wrap.className = 'memda-smart-routing-agent-filter';
      var label = document.createElement('span');
      label.className = 'memda-smart-routing-agent-label';
      label.textContent = 'Manager target';
      wrap.appendChild(label);
      var agents = [{ value: '', label: 'Any' }, { value: 'codex', label: 'Codex' }, { value: 'claude', label: 'Claude' }, { value: 'memda', label: 'Memda' }];
      var active = normalizeSmartRoutingAgent(draft.agentType);
      agents.forEach(function(agent) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'memda-smart-routing-agent-btn';
        if (active === agent.value) btn.classList.add('selected');
        btn.textContent = agent.label;
        btn.onclick = function(e) {
          e.preventDefault();
          e.stopPropagation();
          draftTouched = true;
          draft.agentType = agent.value;
          ctl.rerender();
        };
        wrap.appendChild(btn);
      });
      return wrap;
    }

    function autoRow(option) {
      return {
        key: 'a:' + option.mode,
        label: option.label,
        sublabel: option.description,
        className: 'memda-smart-routing-row',
        badges: [{ text: option.mode === 'manager' ? 'Manager' : 'Auto', tone: 'count' }]
          .concat(option.statusLabel ? [{ text: option.statusLabel, tone: 'gateway', title: option.description }] : []),
        selectedBadges: [{ text: 'Current', tone: 'kind' }],
        current: draft.kind === 'auto' && draft.mode === option.mode,
        after: option.mode === 'manager'
          ? function(ctl) { return draft.kind === 'auto' && draft.mode === 'manager' ? agentFilterBar(ctl) : null; }
          : undefined,
        data: { kind: 'auto', mode: option.mode }
      };
    }

    function providerStatusSummary() {
      var meta = _memdaModelAvailabilityMeta || {};
      var counts = meta.counts || {};
      var providers = Array.isArray(meta.providers) ? meta.providers : [];
      var available = providers.filter(function(provider) { return provider.status === 'available'; }).length;
      var unavailable = providers.filter(function(provider) {
        return provider.status && provider.status !== 'available' && provider.status !== 'empty';
      }).length;
      if (meta.error) return 'Model catalog unavailable';
      if (counts && counts.models !== undefined) {
        var parts = [modelCatalogCountLine(counts, models.length)];
        if (counts.configured_routes) parts.push(counts.configured_routes + ' configured routes');
        if (counts.live) parts.push(counts.live + ' live');
        return parts.join(' · ');
      }
      if (available > 0) return models.length + ' models · ' + available + ' live provider' + (available === 1 ? '' : 's');
      if (unavailable > 0) return models.length + ' models · route health in AI Providers';
      return models.length + ' models';
    }

    function buildRows() {
      if (!draftTouched && !(firstBuild && warmAtOpen) && ws && ws.selectedModel) {
        var restored = draftFromSession(false);
        if (restored.kind === 'model') draft = restored;
      }
      firstBuild = false;
      var meta = _memdaModelAvailabilityMeta;
      if (!models.length && !_memdaModelRegistryLoaded) {
        return { groups: [], footer: 'Model catalog unavailable', error: { title: 'Could not load model catalog', detail: meta && meta.error || '' } };
      }
      var items = dedupeVisibleModels(models);
      var recommended = [];
      var inRecommended = {};
      function recommend(item, kind) {
        recommended.push(modelRow(item, kind));
        inRecommended[item.dedupeKey || modelDedupeKey(item) || item.id] = true;
      }
      var coding = pickRecommended(items, 'coding', function(item) { return item.codingCapable; });
      if (coding) recommend(coding, 'Coding');
      var fast = pickRecommended(items, 'fast', function(item) { return /flash|haiku|mini|fast/i.test(item.label + ' ' + item.modelId); });
      if (fast && (!coding || fast.id !== coding.id)) recommend(fast, 'Fast');
      var deepseek = pickRecommended(items, 'coding', function(item) { return item.provider === 'deepseek'; });
      if (deepseek) recommend(deepseek, 'DeepSeek');
      var kimi = pickRecommended(items, 'coding', function(item) { return item.provider === 'moonshot'; });
      if (kimi) recommend(kimi, 'Kimi');
      var local = pickRecommended(items, 'fast', function(item) { return item.provider === 'ollama' || item.provider === 'mlx'; });
      if (local) recommend(local, 'Local');

      var byMaker = {};
      items.forEach(function(item) {
        (byMaker[item.providerLabel] = byMaker[item.providerLabel] || []).push(item);
      });
      var makers = Object.keys(byMaker).sort(function(a, b) {
        return providerSort(byMaker[a][0].provider) - providerSort(byMaker[b][0].provider);
      });
      var groups = [
        { id: 'auto', label: 'Auto routing', browseOnly: true, rows: SMART_ROUTING_MODES.map(autoRow) },
        { id: 'recommended', label: 'Recommended', browseOnly: true, rows: recommended }
      ];
      makers.forEach(function(maker) {
        groups.push({
          id: 'maker:' + maker,
          label: maker,
          rows: byMaker[maker].map(function(item) {
            var row = modelRow(item);
            // Shown under Recommended while browsing; listed here only when searching.
            row.searchOnly = !!inRecommended[item.dedupeKey || modelDedupeKey(item) || item.id];
            return row;
          })
        });
      });
      return {
        groups: groups,
        footer: providerStatusSummary(),
        emptyMessage: meta && meta.error ? 'Could not load model catalog' : 'No configured models available',
        noMatchMessage: 'No matching models'
      };
    }

    function detail(ctl) {
      var pane = document.createElement('div');
      function line(className, text) {
        var node = document.createElement('div');
        node.className = className;
        node.textContent = text;
        pane.appendChild(node);
        return node;
      }
      line('memda-model-config-eyebrow', draft.kind === 'model' ? 'Selected model' : 'Auto routing');
      line('memda-model-config-title', draft.kind === 'model' ? draft.item.baseLabel : smartRoutingOption(draft.mode).label);
      line('memda-model-config-provider', draft.kind === 'model'
        ? draft.item.providerLabel + (draft.item.routeCount > 1 ? ' · ' + draft.item.routeCount + ' routes' : '')
        : smartRoutingOption(draft.mode).description);
      if (draft.kind !== 'model') return pane;
      var control = draft.item.reasoningControl || { mode: 'fixed', values: [] };
      line('memda-model-effort-label', 'Effort');
      if (!control.override_supported || !control.values || !control.values.length) {
        line('memda-model-effort-fixed', 'Uses model default');
        return pane;
      }
      var choices = document.createElement('div');
      choices.className = 'memda-model-effort-choices';
      control.values.forEach(function(option) {
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'memda-model-effort-choice';
        if ((draft.effort || null) === (option.value || null)) button.classList.add('selected');
        button.textContent = option.value === control.coding_default_value ? option.label + ' · coding default' : option.label;
        button.onclick = function() { draft.effort = option.value || null; ctl.redetail(); };
        choices.appendChild(button);
      });
      pane.appendChild(choices);
      line('memda-model-effort-note', draft.effort === control.coding_default_value
        ? 'Default for Memda coding sessions.'
        : (draft.effort
          ? 'Overrides this session only.'
          : (control.native_default ? 'Provider default: ' + control.native_default + '.' : 'The provider chooses this model\'s native default.')));
      return pane;
    }

    window.CtmModelPicker.open({
      anchor: anchor,
      title: 'Choose Memda model',
      initialTab: 'memda',
      // The component returns focus to the chip on every close; after an Apply the Memda
      // composer takes it (forced, because the chip lives in the session header, which
      // focusInput otherwise treats as focus worth preserving).
      onClose: function(reason) {
        if (reason !== 'applied') return;
        restoreComposerState(id, appliedComposerSnapshot);
        focusInput(id, { force: true });
      },
      tabs: [{
        id: 'memda',
        label: 'Memda',
        searchPlaceholder: 'Search models',
        loading: { text: 'Loading models...', footer: 'Loading model catalog...' },
        actions: [{ id: 'session', label: 'Apply', primary: true }],
        loadRows: function() {
          return loadMemdaModels().then(function(loaded) {
            models = loaded || [];
            return buildRows();
          });
        },
        refresh: function() {
          invalidateMemdaModelCache();
          models = [];
        },
        onSelect: function(row) {
          draftTouched = true;
          var data = row.data;
          if (data.kind === 'model') {
            var control = data.item.reasoningControl;
            var allowed = (control && control.values || []).some(function(option) { return option.value === draft.effort; });
            draft = { kind: 'model', item: data.item, effort: allowed ? draft.effort : (control && control.coding_default_value || null) };
          } else {
            draft = { kind: 'auto', mode: data.mode, agentType: data.mode === 'manager' ? draft.agentType : '', effort: null };
          }
        },
        detail: function(row, ctl) { return detail(ctl); },
        onApply: function() {
          var result = draft.kind === 'model'
            ? setSelectedModel(id, draft.item, draft.effort, { onSelect: onSelect })
            : setSelectedAutoRouting(id, draft.mode, { agentType: draft.agentType, onSelect: onSelect });
          return result.then(function(applied) {
            appliedComposerSnapshot = applied.composerSnapshot || null;
            return applied;
          });
        }
      }]
    });
  }

  // ---------- prompt navigation ----------
  function getPromptEntries(ws) {
    if (ws && Array.isArray(ws.promptEntries)) {
      return ws.promptEntries.map(function(entry, index) {
        return {
          promptIndex: index,
          historyIndex: Number.isFinite(Number(entry.historyIndex)) ? Number(entry.historyIndex) : null,
          historyRowUuid: String(entry.historyRowUuid || ''),
          content: entry.content || entry.text || '',
          timestamp: entry.timestamp || 0
        };
      });
    }
    var prompts = [];
    var messages = (ws && ws.messages) || [];
    for (var i = 0; i < messages.length; i++) {
      var m = messages[i];
      if (!isMemdaPromptMessage(m)) continue;
      prompts.push({
        promptIndex: prompts.length,
        messageIndex: i,
        historyIndex: Number.isFinite(Number(m.historyIndex)) ? Number(m.historyIndex) : null,
        historyRowUuid: historyMessageIdentity(m),
        content: memdaMessageText(m),
        timestamp: m.timestamp || 0
      });
    }
    return prompts;
  }

  function promptPreview(text) {
    if (typeof _extractPromptPreview === 'function') {
      var extracted = _extractPromptPreview(text);
      if (extracted) return extracted;
    }
    var line = String(text || '').split('\n').map(function(s) { return s.trim(); }).filter(Boolean)[0] || '';
    return line || '(empty prompt)';
  }

  function syncPromptMessageDomIndices(id) {
    var ws = getState(id);
    var area = document.getElementById('memda-messages-' + id);
    if (!area) return;
    var nodes = area.querySelectorAll('.memda-msg[data-memda-role="user"]');
    var promptEntries = getPromptEntries(ws);
    for (var i = 0; i < nodes.length; i++) {
      var promptIdx = i;
      var msgIndex = Number(nodes[i].dataset.memdaMessageIndex);
      var msg = ws && Array.isArray(ws.messages) && Number.isFinite(msgIndex) ? ws.messages[msgIndex] : null;
      var domHistoryIndex = Number(nodes[i].dataset.memdaHistoryIndex);
      var historyIndex = Number.isFinite(domHistoryIndex)
        ? domHistoryIndex
        : (msg && Number.isFinite(Number(msg.historyIndex)) ? Number(msg.historyIndex) : null);
      if (historyIndex != null) {
        nodes[i].dataset.memdaHistoryIndex = String(historyIndex);
        for (var p = 0; p < promptEntries.length; p++) {
          if (Number(promptEntries[p].historyIndex) === historyIndex) { promptIdx = p; break; }
        }
      }
      nodes[i].dataset.memdaPromptIdx = String(promptIdx);
    }
  }

  function updatePromptNav(id) {
    var ws = getState(id);
    if (!ws) return;
    var nav = document.getElementById('memda-prompt-nav-' + id);
    if (!nav) return;
    var prompts = getPromptEntries(ws);
    var total = prompts.length;
    if (ws.promptNavIdx >= total) ws.promptNavIdx = -1;
    var prevBtn = nav.querySelector('[data-dir="prev"]');
    var nextBtn = nav.querySelector('[data-dir="next"]');
    if (prevBtn) prevBtn.disabled = total === 0;
    if (nextBtn) nextBtn.disabled = total === 0;
    updateResponseCollapseToggle(id);
  }

  function scrollToLoadedPrompt(id, idx) {
    var ws = getState(id);
    if (!ws) return false;
    var prompts = getPromptEntries(ws);
    if (idx < 0 || idx >= prompts.length) return false;
    syncPromptMessageDomIndices(id);
    var area = document.getElementById('memda-messages-' + id);
    if (!area) return false;
    var entryHistoryIndexRaw = prompts[idx].historyIndex;
    var entryHistoryIndex = Number(entryHistoryIndexRaw);
    var hasEntryHistoryIndex = entryHistoryIndexRaw != null && Number.isFinite(entryHistoryIndex);
    var target = hasEntryHistoryIndex
      ? area.querySelector('.memda-msg[data-memda-history-index="' + entryHistoryIndex + '"]')
      : area.querySelector('.memda-msg[data-memda-prompt-idx="' + idx + '"]');
    if (!target) return false;
    ws.promptNavIdx = idx;
    var areaRect = area.getBoundingClientRect();
    var targetRect = target.getBoundingClientRect();
    var top = Math.max(0, area.scrollTop + (targetRect.top - areaRect.top) - 8);
    area.scrollTop = top;
    updatePromptNav(id);
    return true;
  }

  function requestPromptHistoryWindow(id, entry, idx) {
    var ws = getState(id);
    if (!ws || !entry) return false;
    var promptIdentity = String(entry.historyRowUuid || '');
    if (!promptIdentity) return false;
    if (entry.historyIndex == null) return false;
    var historyIndex = Number(entry.historyIndex);
    var total = Number(ws._histTotal || 0);
    if (!Number.isFinite(historyIndex) || historyIndex < 0 || !Number.isFinite(total) || total <= 0) return false;
    ws._pendingPromptJumpIdx = idx;
    ws._pendingPromptJumpHistoryIndex = historyIndex;
    ws.promptNavIdx = idx;
    updatePromptNav(id);
    return requestHistory(id, 'memda-history-prompt-jump', {
      force: true,
      limit: MEMDA_HISTORY_PAGE,
      around: promptIdentity,
      watermark: false,
      noCache: false,
    });
  }

  function shouldShowJumpToPresent(ws) {
    return !!(ws && (ws._histHasNewer === true || ws._followLive === false));
  }

  function noteUnseenLiveActivity(ws) {
    if (!ws || ws._followLive !== false) return Math.max(0, Number(ws && ws._liveUnreadCount || 0));
    ws._liveUnreadCount = Math.max(0, Number(ws._liveUnreadCount || 0)) + 1;
    return ws._liveUnreadCount;
  }

  function ensureMemdaPresentSentinel(area) {
    if (!area || !area.querySelector) return null;
    var sentinel = area.querySelector('.memda-present-sentinel');
    if (sentinel) return sentinel;
    sentinel = document.createElement('div');
    sentinel.className = 'memda-present-sentinel';
    sentinel.setAttribute('aria-hidden', 'true');
    area.appendChild(sentinel);
    return sentinel;
  }

  function syncMemdaJumpPresentControl(id, ws, button) {
    button = button || document.getElementById('memda-history-jump-present-' + id);
    if (!button || !ws) return false;
    var visible = shouldShowJumpToPresent(ws);
    button.hidden = !visible;
    var unread = Math.max(0, Number(ws._liveUnreadCount || 0));
    button.textContent = unread > 0
      ? (unread + ' new activit' + (unread === 1 ? 'y' : 'ies') + ' · Jump to live')
      : (ws._histHasNewer ? 'Newer messages available · Jump to live' : 'Jump to live');
    button.setAttribute('aria-label', unread > 0
      ? ('Jump to live, ' + unread + ' new activit' + (unread === 1 ? 'y' : 'ies'))
      : 'Jump to live');
    return visible;
  }

  function scrollMemdaToPresent(ws, area) {
    if (!ws || !area) return false;
    ws._followLive = true;
    ws._liveUnreadCount = 0;
    ws._forcingPresentScroll = true;
    var sentinel = ensureMemdaPresentSentinel(area);
    if (sentinel && typeof sentinel.scrollIntoView === 'function') {
      sentinel.scrollIntoView({ behavior: 'auto', block: 'end' });
    }
    scrollToBottom(area, { force: true });
    nextFrame(function() {
      if (area.isConnected === false) {
        ws._forcingPresentScroll = false;
        return;
      }
      var latestSentinel = ensureMemdaPresentSentinel(area);
      if (latestSentinel && typeof latestSentinel.scrollIntoView === 'function') {
        latestSentinel.scrollIntoView({ behavior: 'auto', block: 'end' });
      }
      scrollToBottom(area, { force: true });
      ws._forcingPresentScroll = false;
    });
    return true;
  }

  function settleInitialIdleHistoryViewport(ws, area) {
    if (!ws || !area || ws._initialHistoryViewportSettled === true) return false;
    var prompts = area.querySelectorAll
      ? area.querySelectorAll('.memda-msg[data-memda-role="user"]')
      : [];
    if (!prompts.length) return false;
    ws._initialHistoryViewportSettled = true;
    if (ws.isGenerating === true) return false;

    var latestPrompt = prompts[prompts.length - 1];
    if (!latestPrompt || !latestPrompt.getBoundingClientRect || !area.getBoundingClientRect) {
      return false;
    }
    var areaRect = area.getBoundingClientRect();
    var promptRect = latestPrompt.getBoundingClientRect();
    var fullyVisible = promptRect.top >= areaRect.top && promptRect.bottom <= areaRect.bottom;
    if (fullyVisible) return false;

    area.scrollTop = Math.max(0, area.scrollTop + (promptRect.top - areaRect.top) - 8);
    ws._followLive = false;
    ws._liveUnreadCount = 0;
    return true;
  }

  function jumpMemdaHistoryToPresent(id) {
    var ws = getState(id);
    if (!ws) return false;
    recordMemdaHistoryRepairMetric('memda_history_jump_present_click_total');
    var area = document.getElementById('memda-messages-' + id);
    var scrolled = scrollMemdaToPresent(ws, area);
    syncMemdaJumpPresentControl(id, ws);
    if (!ws._histHasNewer) return scrolled;
    ws._pendingJumpToPresent = true;
    var requested = requestHistory(id, 'memda-history-jump-present', {
      force: true,
      offset: 0,
      watermark: false,
      noCache: false,
    });
    return requested || scrolled;
  }

  function completePendingPromptJump(id, ws) {
    if (!ws || ws._pendingPromptJumpIdx == null) return false;
    var idx = Number(ws._pendingPromptJumpIdx);
    if (!Number.isFinite(idx)) {
      ws._pendingPromptJumpIdx = null;
      ws._pendingPromptJumpHistoryIndex = null;
      return false;
    }
    if (scrollToLoadedPrompt(id, idx)) {
      ws._pendingPromptJumpIdx = null;
      ws._pendingPromptJumpHistoryIndex = null;
      return true;
    }
    return false;
  }

  function jumpToPrompt(id, idx) {
    var ws = getState(id);
    if (!ws) return false;
    var prompts = getPromptEntries(ws);
    if (idx < 0 || idx >= prompts.length) return false;
    if (scrollToLoadedPrompt(id, idx)) return true;
    return requestPromptHistoryWindow(id, prompts[idx], idx);
  }

  function updateResponseCollapseToggle(id) {
    var ws = getState(id);
    var nav = document.getElementById('memda-prompt-nav-' + id);
    if (!ws || !nav) return;
    var btn = nav.querySelector('[data-role="responses-toggle"]');
    if (!btn) return;
    var collapsed = !!ws.turnResponsesCollapsed;
    btn.textContent = collapsed ? 'Expand' : 'Collapse';
    btn.title = collapsed ? 'Expand responses under prompts' : 'Collapse responses under prompts';
    btn.setAttribute('aria-label', btn.title);
    btn.setAttribute('aria-pressed', collapsed ? 'true' : 'false');
  }

  function toggleMemdaResponseCollapse(id) {
    var ws = getState(id);
    if (!ws) return;
    ws.turnResponsesCollapsed = !ws.turnResponsesCollapsed;
    var willOpen = !ws.turnResponsesCollapsed;
    var area = document.getElementById('memda-messages-' + id);
    if (area) {
      // Bulk override: sets an EXPLICIT manual state on every
      // prompt currently rendered — not a reset of per-prompt stickiness —
      // so it persists the same way an individual manual toggle does.
      var details = area.querySelectorAll('.memda-turn-responses');
      for (var i = 0; i < details.length; i++) {
        var d = details[i];
        var key = d.dataset.memdaPromptKey;
        if (key) setPromptCollapseState(ws, id, key, willOpen);
        setDetailsOpenProgrammatic(d, willOpen);
      }
    }
    updatePromptNav(id);
  }

  function promptNavGo(id, dir) {
    var ws = getState(id);
    if (!ws) return;
    var total = getPromptEntries(ws).length;
    if (total === 0) return;
    var idx = ws.promptNavIdx;
    var next = idx < 0 ? (dir < 0 ? total - 1 : 0) : idx + dir;
    if (next < 0 || next >= total) return;
    jumpToPrompt(id, next);
  }

  // ---------- helpers ----------
  // True when the viewport is at (or within `threshold` px of) the bottom. Used to
  // decide whether new content should "stick" to the bottom (Claude/ChatGPT behavior):
  // we only auto-scroll when the user was already reading the latest content, never
  // while they have scrolled up into history.
  function isNearBottom(el, threshold) {
    if (!el) return false;
    if (typeof threshold !== 'number') threshold = 120;
    return (el.scrollHeight - el.scrollTop - el.clientHeight) <= threshold;
  }

  // Stick the viewport to the bottom. With `opts.force` falsey this is a no-op —
  // callers are expected to pass `{ force: wasNearBottom }` where `wasNearBottom`
  // was captured BEFORE the new content changed the height, so a streaming/status
  // update can't yank the view down while the user is reading scrollback. A bare
  // call (no opts) forces, for explicit actions (user send, first history load).
  function scrollToBottom(el, opts) {
    if (!el) return;
    var force = opts ? !!opts.force : true;
    if (!force) return;
    el.scrollTop = el.scrollHeight;
    // the newest request re-captures the intent, so the pending frame compares
    // against the top the latest caller scheduled rather than a superseded one.
    el._memdaFollowBottomTop = el.scrollTop;
    requestOwnerFrame(el, '_memdaFollowBottomRaf', function followMemdaBottom() {
      // A prior render may still have a follow-bottom frame queued when the
      // user (or a newer render) moves the viewport. Do not let that stale
      // intent overwrite the newer scroll position.
      if (el.scrollTop !== el._memdaFollowBottomTop) return;
      el.scrollTop = el.scrollHeight;
    });
  }

  // When editing a prompt mid-history, bring the edit card into view instead of
  // jumping to the bottom. Uses rAF so it lands after the render's own
  // scroll/focus work (which would otherwise leave the edit box scrolled away).
  function scrollEditCardIntoView(messagesArea) {
    if (!messagesArea) return;
    requestOwnerFrame(messagesArea, '_memdaEditRevealRaf', function revealMemdaEditCard() {
      var card = messagesArea.querySelector('.memda-edit-card');
      var target = card || messagesArea.querySelector('.memda-edit-input');
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'center', behavior: 'auto' });
      }
    });
  }

  function createThinking() {
    var el = document.createElement('div');
    el.className = 'memda-thinking';
    var label = document.createElement('span');
    label.textContent = 'Memda is thinking';
    el.appendChild(label);
    var dots = document.createElement('span');
    dots.className = 'memda-thinking-dots';
    for (var i = 0; i < 3; i++) {
      dots.appendChild(document.createElement('span'));
    }
    el.appendChild(dots);
    return el;
  }

  function removeThinking(container) {
    var els = container.querySelectorAll('.memda-thinking');
    for (var i = 0; i < els.length; i++) {
      els[i].remove();
    }
  }

  function removeLiveProgressCards(container) {
    if (!container) return;
    var liveCards = container.querySelectorAll('.memda-tool-card[id^="memda-tc-"], .memda-live-activity, .memda-live-narration');
    for (var i = 0; i < liveCards.length; i++) liveCards[i].remove();
  }

  function updateSendButton(id, generating) {
    var container = document.getElementById('memda-session-' + id);
    if (!container) return;
    var btn = container.querySelector('.memda-send-btn');
    var input = container.querySelector('.memda-input');
    var attach = container.querySelector('.memda-attach-btn');
    var interject = container.querySelector('.memda-interject-btn');
    if (interject) interject.hidden = !generating;
    if (generating) {
      // Show stop button
      if (btn) {
        btn.textContent = '\u25A0';
        btn.style.background = '#ef4444';
        btn.title = 'Stop Memda';
        btn.setAttribute('aria-label', 'Stop Memda');
        btn.onclick = function() { dispatchMemdaCancel(id); };
      }
      // Keep the composer editable while Memda is working so users can draft
      // the next message. sendMessage() still guards against a second in-flight
      // request until the current turn finishes or is cancelled.
      if (input) input.disabled = false;
      if (attach) attach.disabled = false;
      focusInput(id);
    } else {
      // Show send button
      var currentState = getState(id);
      var pendingAttach = hasPendingAttachments(currentState);
      var failedAttach = hasFailedAttachments(currentState);
      if (btn) {
        btn.textContent = '\u2191';
        btn.style.background = '';
        btn.setAttribute('aria-label', failedAttach ? 'Image upload failed' : (pendingAttach ? 'Waiting for image' : 'Send message'));
        btn.onclick = function() { sendMessage(id); };
        // Gate send until a pasted image finishes compressing, so the message
        // can't fire without its attachment.
        btn.disabled = pendingAttach;
        btn.title = failedAttach ? 'Retry or remove the failed image' : (pendingAttach ? 'Waiting for image upload' : 'Send message');
        btn.style.opacity = pendingAttach ? '0.5' : '';
        btn.style.cursor = pendingAttach ? 'progress' : '';
      }
      if (input) input.disabled = false;
      if (attach) attach.disabled = false;
      focusInput(id);
    }
  }

  function fmtTokens(n) {
    if (!n) return '0';
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
    return String(n);
  }

  function fmtCost(n) {
    var v = Number(n) || 0;
    if (v > 0 && v < 0.01) return '<$0.01';
    return '$' + v.toFixed(2);
  }

  // Build the per-session usage line: "ctx 48.2k/200k (24%) · 312k tok · $1.84".
  // Context segment is omitted when the model's window is unknown. Returns '' when
  // there's nothing to show. `compact:true` drops the "tok" total for the top chip.
  function formatUsageLine(usage, compact) {
    if (!usage) return '';
    var parts = [];
    if (usage.contextTokens && usage.contextMax) {
      parts.push('ctx ' + fmtTokens(usage.contextTokens) + '/' + fmtTokens(usage.contextMax)
        + (usage.contextPct != null ? ' (' + usage.contextPct + '%)' : ''));
    } else if (usage.contextTokens) {
      parts.push('ctx ' + fmtTokens(usage.contextTokens));
    }
    if (!compact && usage.cumulativeTokens) parts.push(fmtTokens(usage.cumulativeTokens) + ' tok');
    if (usage.costUsd) parts.push(fmtCost(usage.costUsd));
    return parts.join(' · ');
  }

  // Push the live, accurate usage snapshot into the CTM session model-chip token
  // badge (the "· 65.2k · 33%" pill next to the model name) so it matches the
  // WORK-bar figure instead of the server's stale per-conversation estimate.
  function applyUsageToModelBadge(id, usage) {
    if (typeof window.applyMemdaLiveUsage === 'function') window.applyMemdaLiveUsage(id, usage);
  }

  function updateHeaderStats(id) {
    var ws = getState(id);
    if (!ws) return;

    // Update meta line
    var meta = document.getElementById('memda-meta-' + id);
    var countEl = meta && meta.querySelector('.session-meta-count');
    if (countEl) {
      if (historyStatusForSession(id, ws) === 'loading' && (ws.messageCount || 0) === 0) {
        countEl.textContent = 'Loading…';
      } else if (ws.historyCounts) {
        countEl.textContent = ws.historyCounts.events + ' events · ' + ws.historyCounts.prompts + ' prompts';
      } else {
        countEl.textContent = ws.messageCount + ' msgs';
      }
    }

    // Update token badge
    var tokenEl = document.getElementById('memda-tokens-' + id);
    if (tokenEl) {
      tokenEl.textContent = fmtTokens(ws.totalTokens);
    }

    // Update cost badge
    var costEl = document.getElementById('memda-cost-' + id);
    if (costEl) {
      costEl.textContent = '$' + ws.totalCost.toFixed(2);
    }

    updatePromptNav(id);
    _updateMemdaCompactBanner(id);
    _updateMemdaInterruptedBanner(id);
  }

  function handleModel(msg) {
    var id = msg.id;
    var s = state.sessions.get(id);
    if (!s) return;
    s.meta = s.meta || {};
    var hasModelField = Object.prototype.hasOwnProperty.call(msg, 'model_id')
      || Object.prototype.hasOwnProperty.call(msg, 'modelId');
    var modelId = hasModelField ? (msg.model_id || msg.modelId || '') : '';
    if (hasModelField) {
      if (modelId) s.meta.model_id = modelId;
      else delete s.meta.model_id;
    }
    if (Object.prototype.hasOwnProperty.call(msg, 'model_provider')) {
      if (msg.model_provider) s.meta.model_provider = msg.model_provider;
      else delete s.meta.model_provider;
    } else if (Object.prototype.hasOwnProperty.call(msg, 'modelProvider')) {
      if (msg.modelProvider) s.meta.model_provider = msg.modelProvider;
      else delete s.meta.model_provider;
    }
    if (Object.prototype.hasOwnProperty.call(msg, 'model_registry_id') || Object.prototype.hasOwnProperty.call(msg, 'modelRegistryId')) {
      var registryId = msg.model_registry_id || msg.modelRegistryId || '';
      if (registryId) s.meta.model_registry_id = registryId;
      else delete s.meta.model_registry_id;
    }
    if (Object.prototype.hasOwnProperty.call(msg, 'model_provider_id') || Object.prototype.hasOwnProperty.call(msg, 'modelProviderId')) {
      var providerId = msg.model_provider_id || msg.modelProviderId || '';
      if (providerId) s.meta.model_provider_id = providerId;
      else delete s.meta.model_provider_id;
    }
    if (typeof msg.model_pinned === 'boolean' || typeof msg.modelPinned === 'boolean') {
      s.meta.model_pinned = msg.model_pinned === true || msg.modelPinned === true;
    }
    if (Object.prototype.hasOwnProperty.call(msg, 'reasoning_effort') || Object.prototype.hasOwnProperty.call(msg, 'reasoningEffort')) {
      s.meta.reasoning_effort = msg.reasoning_effort || msg.reasoningEffort || null;
    }
    var smartRoutingMsg = msg.smartRouting && typeof msg.smartRouting === 'object' ? msg.smartRouting : null;
    var smartRoutingMode = (smartRoutingMsg && smartRoutingMsg.mode) || msg.smart_routing_mode || msg.smartRoutingMode || '';
    var smartRoutingAgent = (smartRoutingMsg && smartRoutingMsg.agentType) || msg.smart_routing_agent_filter || msg.smartRoutingAgentFilter || '';
    if (smartRoutingMode) {
      s.meta.smart_routing_mode = normalizeSmartRoutingMode(smartRoutingMode);
      s.meta.smartRoutingMode = s.meta.smart_routing_mode;
    }
    if (smartRoutingAgent || smartRoutingMode) {
      s.meta.smart_routing_agent_filter = normalizeSmartRoutingAgent(smartRoutingAgent);
      s.meta.smartRoutingAgentFilter = s.meta.smart_routing_agent_filter;
    }
    var ws = getState(id);
    if (!ws) return;
    if (smartRoutingMode || smartRoutingAgent) {
      ws.smartRoutingMode = normalizeSmartRoutingMode(smartRoutingMode || ws.smartRoutingMode);
      ws.smartRoutingAgentType = normalizeSmartRoutingAgent(smartRoutingAgent || ws.smartRoutingAgentType);
    }
    if (hasModelField && !modelId) {
      ws.selectedModel = '';
      ws.selectedModelRegistryId = '';
      ws.selectedModelLabel = '';
      ws.selectedModelProviderType = '';
      ws.selectedModelProvider = '';
      ws.selectedReasoningEffort = null;
      ws._modelManual = false;
      syncMemdaModelButtons(id);
      return;
    }
    if (!modelId) return;
    var sameManualModel = ws._modelManual
      && ws.selectedModel === modelId
      && (!msg.model_provider || ws.selectedModelProviderType === msg.model_provider);
    if (ws._modelManual && !sameManualModel) return;
    ws.selectedModel = normalizeSessionModelId(modelId);
    ws.selectedModelRegistryId = msg.model_registry_id || msg.modelRegistryId || '';
    ws.selectedModelLabel = '';
    ws.selectedModelProviderType = msg.model_provider || ws.selectedModelProviderType || '';
    ws.selectedModelProvider = msg.model_provider ? providerLabel(msg.model_provider) : ws.selectedModelProvider;
    if (Object.prototype.hasOwnProperty.call(msg, 'reasoning_effort') || Object.prototype.hasOwnProperty.call(msg, 'reasoningEffort')) {
      ws.selectedReasoningEffort = msg.reasoning_effort || msg.reasoningEffort || null;
    }
    if (msg.model_pinned === true || msg.modelPinned === true) ws._modelManual = true;
    syncMemdaModelButtons(id);
  }

  // flush unsaved composer drafts before the page can lose them —
  // visibilitychange fires on tab-away/backgrounding, pagehide on
  // reload/close/navigation (bfcache-safe, unlike 'unload').
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('pointerdown', captureActiveMemdaSessionScroll, true);
    document.addEventListener('visibilitychange', function() {
      if (document.visibilityState === 'hidden') {
        captureActiveMemdaSessionScroll();
        flushAllPendingMemdaDrafts();
      } else {
        state.sessions.forEach(function(session, id) {
          if (session && session.meta && session.meta.type === 'memda') {
            var ws = getState(id);
            if (ws && (ws.historyStatus === 'error' || ws._historyDegraded)) {
              requestHistory(id, 'history-visible-retry', { force: true });
            }
          }
        });
      }
    });
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', captureActiveMemdaSessionScroll);
    window.addEventListener('pagehide', flushAllPendingMemdaDrafts);
    window.addEventListener('pagehide', function(event) {
      if (event && event.persisted === true) suspendExternalInteractionClients();
      else disposeAllSessions('pagehide');
    });
    window.addEventListener('pageshow', function(event) {
      if (event && event.persisted === true) restoreExternalInteractionClients();
    });
  }

  // ---------- public API ----------
  return {
    getState: getState,
    disposeSession: disposeSession,
    _disposeAllSessionsForTest: disposeAllSessions,
    _suspendExternalInteractionClientsForTest: suspendExternalInteractionClients,
    _restoreExternalInteractionClientsForTest: restoreExternalInteractionClients,
    _setExternalInteractionClientForTest: function(id, client) {
      var previous = _externalInteractionClients.get(id);
      if (previous && previous !== client && typeof previous.close === 'function') previous.close();
      _externalInteractionClients.set(id, client);
    },
    requestHistory: requestHistory,
    _requestOlderHistoryForTest: requestOlderHistory,
    _requestNewerHistoryForTest: requestNewerHistory,
    _requestHistoryReprojectionForTest: requestHistoryReprojection,
    markHistoryLoading: markHistoryLoading,
    markHistoryLoaded: markHistoryLoaded,
    historyStatusForSession: historyStatusForSession,
    _createHistoryLifecycleForTest: createHistoryLifecycle,
    _beginHistoryLifecycleRequestForTest: beginHistoryLifecycleRequest,
    _historyControllerForTest: function(history) {
      return _historyTestControllerByProjection.get(history) || null;
    },
    _historyOperationForTest: function(history, requestId) {
      var controller = _historyTestControllerByProjection.get(history);
      return controller ? controller.operation(requestId) : null;
    },
    _attachHistoryControllerForTest: function(ws, history) {
      ws.historyOperationController = _historyTestControllerByProjection.get(history) || null;
      return ws.historyOperationController;
    },
    _applyHistoryLifecycleEnvelopeForTest: applyHistoryLifecycleEnvelope,
    _applyHistoryLifecycleEventForTest: applyHistoryLifecycleEvent,
    _deriveHistoryPresentationForTest: deriveHistoryPresentation,
    _historyPresentationForSessionForTest: historyPresentationForSession,
    _recordHistoryLifecycleTelemetryForTest: recordHistoryLifecycleTelemetry,
    _historyGapRepairRequestForTest: historyGapRepairRequest,
    _historyLifecycleEnvelopeFromMessageForTest: historyLifecycleEnvelopeFromMessage,
    _refreshHistoryPresentationForTest: refreshHistoryPresentation,
    _renderHistoryContentStatusForTest: _renderHistoryContentStatus,
    _updateHistoryCatchUpStallStateForTest: updateHistoryCatchUpStallState,
    _markHistoryRequestTimedOutForTest: markHistoryRequestTimedOut,
    _recoverRejectedHistoryPageForTest: recoverRejectedHistoryPage,
    streamLivenessDecision: streamLivenessDecision,
    workIsolationLabel: workIsolationLabel,
    messageRenderNeedsRestart: messageRenderNeedsRestart,
    activateSession: activateSession,
    renderSession: renderSession,
    _cleanupMessageAreaArtifactsForTest: cleanupMessageAreaArtifacts,
    _refreshLiveNarrationForTest: refreshLiveNarration,
    _refreshLiveActivityForTest: refreshLiveActivity,
    _renderMessagesIncrementallyForTest: renderMessagesIncrementally,
    _currentMemdaResponseHostForTest: currentMemdaResponseHost,
    sendMessage: sendMessage,
    sendExternalMessage: sendOutboundMessage,
    sendQueuedMessage: sendQueuedMessage,
    drainPromptOutboxes: drainPromptOutboxes,
    confirmPromptDelivery: confirmPromptDelivery,
    restoreOutboxPrompt: restoreOutboxPrompt,
    renderPromptOutboxEntries: renderPromptOutboxEntries,
    handleQueueState: handleQueueState,
    handleWorkState: handleWorkState,
    _renderGoalStripForTest: renderGoalStrip,
    _dispatchDurableGoalActionForTest: dispatchDurableGoalAction,
    handlePermissionAck: handlePermissionAck,
    handleCancelAck: handleCancelAck,
    _invalidatePermissionSurfacesForTest: invalidatePermissionSurfaces,
    _rememberPermissionStateForTest: rememberPermissionState,
    _permissionStateEntryForTest: function(permId) { return permissionStateById.get(permId) || null; },
    _permissionManagedInWorkBarForTest: permissionManagedInWorkBar,
    _evictOrphanedPermissionStateForSessionForTest: evictOrphanedPermissionStateForSession,
    _permissionTerminalCopyForTest: permissionTerminalCopy,
    _dispatchMemdaCancelForTest: dispatchMemdaCancel,
    handleUser: handleUser,
    handleProgress: handleProgress,
    handleResponse: handleResponse,
    handleHistory: handleHistory,
    _injectHistoryForTest: injectHistoryForTest, _hydratePromptOutboxEntriesForTest: hydratePromptOutboxEntries,
    handleHistoryReprojectResult: handleHistoryReprojectResult,
    handleConversationUpdated: handleConversationUpdated,
    handleContentGenerationChanged: handleContentGenerationChanged,
    handleTranscriptAppend: handleTranscriptAppend,
    handleMemdaTurnTerminal: handleMemdaTurnTerminal,
    handleError: handleError,
    handleModel: handleModel,
    handleModelChangeResult: handleModelChangeResult,
    handleGlobalEscape: handleGlobalEscape,
    confirmCancelActiveRun: confirmCancelActiveRun,
    editMessage: editMessage,
    cancelEdit: cancelEdit,
    submitEdit: submitEdit,
    deleteFromPrompt: deleteFromPrompt,
    switchBranchTree: switchBranchTree,
    saveMemdaBranchSnapshot: saveMemdaBranchSnapshot,
    branchSafeAttachments: branchSafeAttachments,
    upsertUserMessageById: upsertUserMessageById,
    buildMessageTree: buildMessageTree,
    activePathFromHead: activePathFromHead,
    newestLeaf: newestLeaf,
    resolveProjectionHead: resolveProjectionHead,
    defaultHeadLeaf: defaultHeadLeaf,
    pagerForNode: pagerForNode,
    switchSiblingHead: switchSiblingHead,
    messagesAllHaveUuids: messagesAllHaveUuids,
    isSyntheticBranchUuid: isSyntheticBranchUuid,
    branchTreeActive: branchTreeActive,
    applyTreeProjection: applyTreeProjection,
    _applyHistoryProjectionMetadataForTest: applyHistoryProjectionMetadata,
    _setHistoryRepairStateForTest: setHistoryRepairState,
    _showHistoryRepairWarningForTest: showHistoryRepairWarning,
    _isStructuralProjectionFailureForTest: isStructuralProjectionFailure,
    _permissionCardActionsForTest: permissionCardActions,
    _permissionViewModelForTest: permissionViewModel,
    _permissionAckResolvedLabelForTest: permissionAckResolvedLabel,
    mergeHistoryRowsByIdentity: mergeHistoryRowsByIdentity,
    countTranscriptOrderInversions: countTranscriptOrderInversions,
    _reportTranscriptOrderInversionsIfAnyForTest: reportTranscriptOrderInversionsIfAny,
    // seams onto the real ordering
    // authority (comparator, key projection, funnel) for tests/memda-conv-order-*.test.js.
    transcriptOrderValue: transcriptOrderValue,
    compareTranscriptOrder: compareTranscriptOrder,
    _applyTranscriptMutationForTest: applyTranscriptMutation,
    _stampLiveTranscriptRowForTest: stampLiveTranscriptRow,
    _adoptServerOrderStampForTest: adoptServerOrderStamp,
    _memdaHistoryRepairCountersForTest: function() { return _memdaHistoryRepairCounters; },
    mergeLoadedHistoryRange: mergeLoadedHistoryRange,
    shouldShowJumpToPresent: shouldShowJumpToPresent,
    _scrollMemdaToPresentForTest: scrollMemdaToPresent,
    _noteUnseenLiveActivityForTest: noteUnseenLiveActivity,
    _historyRangePresentationForTest: historyRangePresentation,
    _mergeRecentHistoryDuringImportForTest: mergeRecentHistoryDuringImport,
    automaticRetryPrompt: automaticRetryPrompt,
    refreshCanonicalProjections: refreshCanonicalProjections,
    _loadCanonicalDiagnosticsForTest: loadCanonicalDiagnostics,
    _reduceReasoningStateForTest: reduceReasoningState,
    _reasoningStatePresentationForTest: reasoningStatePresentation,
    _reasoningVisibilitySignatureForTest: reasoningVisibilitySignature,
    _compareReasoningParityForTest: compareReasoningParity,
    _preserveReasoningParityForTest: preserveReasoningParityExpectation,
    canonicalSourceIds: canonicalSourceIds,
    setHistoryView: setHistoryView,
    setSurfacePreference: function(id, surface) {
      return setMemdaSurface(id, getState(id), surface, { remember: false, source: 'server' });
    },
    rebuildHistoryIntegrity: rebuildHistoryIntegrity,
    graftOptimisticSibling: graftOptimisticSibling,
    promptNavGo: promptNavGo,
    jumpHistoryToPresent: jumpMemdaHistoryToPresent,
    updatePromptNav: updatePromptNav,
    openModelPicker: openMemdaModelPicker,
    syncModelButtons: syncMemdaModelButtons,
    invalidateModelCache: invalidateMemdaModelCache,
    _renderToolCardForTest: renderToolCard,
    _renderFinalAnswerForTest: renderFinalAnswerCard,
    _renderExternalActionAuditForTest: renderExternalActionAuditCard,
    _renderLiveActivityForTest: renderLiveActivity,
    _completedLiveActivityMessageForTest: completedLiveActivityMessage,
    _stoppedLiveActivityMessageForTest: stoppedLiveActivityMessage,
    _appendStoppedTurnActivityForTest: appendStoppedTurnActivity,
    // pure helpers (no DOM) — the testable seam for the terminal
    // card's reason-phrase mapping and button-decision logic. See
    // tests/memda-terminal-presentation.test.js.
    _terminalPresentationForTest: terminalPresentation,
    _terminalReasonPhraseForTest: terminalReasonPhrase,
    _terminalFailedKindPhrasesForTest: TERMINAL_FAILED_KIND_PHRASES,
    _terminalActionsForTest: decideTerminalActions,
    // tool-card settle/label seams — tests/memda-session-terminal-labels.test.js.
    _settleTerminalToolCallsForTest: settleTerminalToolCalls,
    _toolStatusLabelForTest: toolStatusLabel, _fmtLatencyForTest: fmtLatency, _extractDurationLabelForTest: _extractDurationLabel, // rows 3-4 duration seams
    // Turn-level terminal precedence + the failed-turn
    // no-answer-card rule. See
    // tests/memda-terminal-render-truth.test.js.
    _turnTerminalPresentationForTest: turnTerminalPresentation,
    _turnTerminalSummaryLabelForTest: turnTerminalSummaryLabel,
    _projectAssistantResponsePartsForTest: projectAssistantResponseParts,
    _renderFailedTurnNarrationPanelForTest: renderFailedTurnNarrationPanel,
    _renderMemdaTurnForTest: renderMemdaTurn,
    _renderTurnAnswerMessageForTest: renderTurnAnswerMessage, _renderMessageForTest: renderMessage,
    _updateLatestTurnResponseSummaryForLiveActivityForTest: updateLatestTurnResponseSummaryForLiveActivity,
    _providerAttemptClassesForTest: providerAttemptClasses,
    _providerAttemptSummaryForTest: providerAttemptSummary,
    // pure helpers (no DOM) — see
    // tests/memda-liveness-and-notifications.test.js.
    _formatElapsedClockForTest: formatElapsedClock,
    _formatAgoClockForTest: formatAgoClock,
    _workLivenessLineForTest: workLivenessLine,
    _workDrawerLivenessLineForTest: workDrawerLivenessLine,
    // tests/memda-session-running-heartbeat.test.js.
    _noOutputHeartbeatLineForTest: noOutputHeartbeatLine,
    _noteMemdaContentPartForTest: noteMemdaContentPart,
    _retryLivenessLineForTest: retryLivenessLine,
    _recordUnknownProgressEventForTest: recordUnknownProgressEvent,
    _strandedQueueDecisionForTest: decideStrandedQueue,
    _notificationEligibilityForTest: decideMemdaTerminalNotification,
    captureSessionScroll: function(id) {
      return captureMemdaSessionScroll(id, document.getElementById('memda-messages-' + id));
    },
    _captureSessionScrollForTest: captureMemdaSessionScroll,
    _announceActivityPhaseForTest: announceMemdaActivityPhase,
    _setGeneratingForTest: function(id, generating) {
      return setMemdaGenerating(id, getState(id), generating);
    },
    // Pure (no-DOM) seams for the giant-stream-part clamp. See
    // tests/stream-part-clamp.test.js.
    _appendLiveTurnSegmentForTest: appendLiveTurnSegment,
    _appendLiveNarrationDeltaForTest: appendLiveNarrationDelta,
    _reconcileLiveNarrationForTest: reconcileLiveNarration,
    _repairMemdaTurnResponsesForRenderForTest: repairMemdaTurnResponsesForRender,
    _activityHeaderCopyForTest: activityHeaderCopy,
    _applyStreamClampToToolCallForTest: _applyStreamClampToToolCall,
    _uniqueTurnStepCountForTest: uniqueTurnStepCount,
    _turnResponseSummaryForTest: turnResponseSummary,
    _partialNarrationPresentationForTest: partialNarrationPresentation,
    _reinsertStrayRowsForTest: reinsertStrayRows,
    _groupMemdaMessagesIntoTurnsForTest: groupMemdaMessagesIntoTurns,
    // Turn identity/terminal seams. See tests/memda-conv-turn-pairing.test.js.
    // Lazy wrappers -- a direct sessionRuntimeHelpers() reference here ran at MODULE LOAD, throwing in any harness that loads this file without memda-session-runtime-helpers.js first.
    _turnTerminalOfForTest: function() { return sessionRuntimeHelpers().turnTerminalOf.apply(null, arguments); },
    _emptyTurnPresentationForTest: function() { return sessionRuntimeHelpers().emptyTurnPresentation.apply(null, arguments); },
    _renderThinkingBlocksForTest: function() { return sessionRuntimeHelpers().renderThinkingBlocks.apply(null, arguments); }, _splitReasoningHeaderForTest: function() { return sessionRuntimeHelpers().splitReasoningHeader.apply(null, arguments); },
    _turnIdentityOfForTest: turnIdentityOf,
    _hasOpenUserTurnForTest: hasOpenUserTurn,
    _captureLiveTurnStateForTest: captureLiveTurnState,
    _latestUserMessageUuidForTest: latestUserMessageUuid,
    _mergeCapturedOpenTurnForTest: mergeCapturedOpenTurn,
    _promptCollapseKeyCandidatesForTest: promptCollapseKeyCandidates,
    _insertOutboxGhostForTest: function(messages, ghost) {
      return insertOutboxGhostOrdered(messages.slice(), ghost);
    },
    reconcilePromptOutbox: reconcileOutboxAgainstHistory,
    // test-only seams
    // onto the two real Interject/soft-send call sites so a unit test drives the
    // actual codingRunId-selection logic instead of re-implementing it. See
    // tests/memda-interject-runtime-turn-id.test.js.
    _sendNowForTest: sendNow,
    _interjectQueuedItemForTest: interjectQueuedItem,
    // — test seam onto
    // the real WORK bar render path so a click-storm test can drive the exact
    // function the 1s liveness ticker calls, instead of re-implementing the
    // signature-cache fast path it is verifying. See
    // tests/memda-workbar-click-storm.test.js.
    _renderWorkBarForTest: renderWorkBar,
    // incident replay (see tests/memda-dead-buttons-incident-replay.test.js)
    // — the real inline-card constructor, so the replay can assert the card
    // and the WORK bar agree on the terminal outcome, not just one surface.
    _renderPermissionCardForTest: renderPermissionCard,
    _renderPermissionCardForHistoryForTest: renderPermissionCardForHistory,
    // Prompt-history recall seams (no DOM) — see tests/memda-input-history-attachments.test.js.
    _seedInputHistoryFromMessagesForTest: seedInputHistoryFromMessages,
    _normalizeInputHistoryEntryForTest: normalizeInputHistoryEntry,
  };
})();
