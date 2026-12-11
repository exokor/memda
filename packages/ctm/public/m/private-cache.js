'use strict';

(function exposeMobilePrivateCache(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMMobilePrivateCache = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  function createMobilePrivateCache(options = {}) {
    const state = options.state || {};
    const limits = options.limits || {};
    const dependencies = options.dependencies || {};
    const getCapturedStorage = options.getCapturedStorage || (() => null);
    const isCurrent = options.isCurrent || (() => false);

    function capture() {
      const captured = getCapturedStorage();
      return captured?.lease && captured.storage && isCurrent(captured.lease) ? captured : null;
    }
    function current(captured) { return Boolean(captured?.lease && isCurrent(captured.lease)); }
    function read(name) {
      const captured = capture();
      if (!captured) return null;
      try {
        const value = captured.storage.getItem(name);
        return current(captured) ? { captured, value } : null;
      } catch { return null; }
    }
    function write(captured, name, value) {
      if (!current(captured)) return false;
      try {
        captured.storage.setItem(name, value);
        return current(captured);
      } catch { return false; }
    }
    function remove(captured, name) {
      if (!current(captured)) return false;
      try {
        captured.storage.removeItem(name);
        return current(captured);
      } catch { return false; }
    }
    function dismissedStatusCardEntries() {
      const observed = dependencies.observedTimeMs || ((value) => Number(value) || 0);
      return Array.from((state.dismissedStatusCards || new Map()).entries()).map(([sessionId, record]) => ({
        sessionId, dismissedAt: observed(record?.dismissedAt), agentOutputMs: observed(record?.agentOutputMs ?? record?.lastAgentOutputAt),
      })).filter((record) => record.sessionId && record.dismissedAt > 0).sort((a, b) => b.dismissedAt - a.dismissedAt)
        .slice(0, Number(limits.dismissedStatusCardsMax) || 200);
    }
    function saveDismissedStatusCards() {
      const captured = capture();
      return captured && write(captured, 'dismissedStatusCards.v1', JSON.stringify({ updatedAt: Date.now(), sessions: dismissedStatusCardEntries() }));
    }
    function loadDismissedStatusCards() {
      const captured = capture();
      if (!captured) return false;
      state.dismissedStatusCards = new Map();
      try {
        const parsed = JSON.parse(captured.storage.getItem('dismissedStatusCards.v1') || 'null');
        if (!current(captured)) return false;
        const observed = dependencies.observedTimeMs || ((value) => Number(value) || 0);
        for (const item of (Array.isArray(parsed?.sessions) ? parsed.sessions : []).slice(0, Number(limits.dismissedStatusCardsMax) || 200)) {
          const sessionId = String(item?.sessionId || '').trim(), dismissedAt = observed(item?.dismissedAt);
          if (sessionId && dismissedAt) state.dismissedStatusCards.set(sessionId, { dismissedAt, agentOutputMs: observed(item?.agentOutputMs ?? item?.lastAgentOutputAt) });
        }
        return current(captured);
      } catch { return current(captured); }
    }

    function normalizeCachedWorktreeStatus(worktree) {
      if (!worktree || typeof worktree !== 'object') return null;
      const copy = {};
      for (const key of ['branch', 'worktreeName', 'worktreePath', 'state', 'summary', 'isMain', 'dirtyFiles', 'trackedDirtyFiles', 'untrackedFiles', 'unmergedCommits', 'unpushedCommits', 'ahead', 'behind', 'needsAttention', 'mainRemote']) {
        if (worktree[key] != null) copy[key] = worktree[key];
      }
      return Object.keys(copy).length ? copy : null;
    }
    // The three canonical authority fields go through the SHARED bounded projection — the same
    // one the header, the row and the sheet read — with OWN/null semantics (an explicit null is a
    // declared "cannot establish an owner" and survives the round trip; a key absent at the top level
    // still falls back to the desktop `meta.*` representation). Only the agreed fields and their
    // bounded values are ever copied: no raw error/env/unknown nested object can reach the storage.
    const AUTHORITY_CARD_KEYS = ['model_owner', 'model_observation_health', 'model_switch_event'];
    // Resolved lazily: the phone page loads coding-session-model-presentation.js before this file,
    // and Node tests reach it through the module system. Without it NO authority field is written at
    // all (fail closed: never raw, unbounded data in LocalStorage).
    function sharedAuthorityApi() {
      const globalApi = typeof globalThis !== 'undefined' ? globalThis.CTMCodingModelPresentation : null;
      if (globalApi && typeof globalApi.boundedAuthorityFields === 'function') return globalApi;
      if (typeof require === 'function') {
        try {
          const required = require('../js/coding-session-model-presentation');
          if (required && typeof required.boundedAuthorityFields === 'function') return required;
        } catch { /* expected: a browser has no module loader */ }
      }
      return null;
    }
    function boundedAuthorityFields(card) {
      const api = sharedAuthorityApi();
      return api ? api.boundedAuthorityFields(card) : null;
    }
    // A DISK RESTORE is not a fresh live verification: a snapshot that was current when it was saved
    // comes back as `restored`, with its own last-success revision and receipt timestamps untouched.
    // This is not a second authority algorithm — it decides only whether a STORED claim may be
    // re-labelled as a restore, and fails closed to the bounded unavailable vocabulary when the
    // stored owner and its health do not describe the same owner. The save path never downgrades,
    // and a later live update replaces this immediately.
    function restoreOriginHealth(health, owner) {
      if (!health || typeof health !== 'object' || Array.isArray(health) || health.status !== 'current') return health;
      const healthOwner = health.owner;
      const same = !!owner && !!healthOwner && typeof owner === 'object' && typeof healthOwner === 'object'
        && owner.ctmSessionId === healthOwner.ctmSessionId && owner.agentType === healthOwner.agentType
        && owner.providerSessionId === healthOwner.providerSessionId && owner.processGeneration === healthOwner.processGeneration;
      if (!same) return { status: 'unavailable', reason: 'owner_unavailable', owner: null, lastSuccessRevision: null };
      return { ...health, status: 'restored', reason: 'restored' };
    }
    function normalizeCachedSessionCard(card, origin = null) {
      if (!card || !card.id) return null;
      const copy = {};
      for (const key of ['id', 'sessionId', 'title', 'titleView', 'aiTitle', 'displayTitle', 'userRenamed', 'type', 'session_type', 'sessionType', 'runtime_type', 'runtimeType', 'memda_owned', 'memdaOwned', 'native_memda_session', 'nativeMemdaSession', 'memda_chat_session', 'memdaChatSession', 'agentMode', 'agent_mode', 'agentKind', 'agent_kind', 'taskType', 'task_type', 'agent', 'provider', 'model', 'model_id', 'model_state', 'modelState', 'lead_route', 'subagent_pick', 'modelProvider', 'model_provider', 'providerType', 'llmProvider', 'memda_model_id', 'memda_model_provider', 'runtime_model_id', 'runtime_model_provider', 'project', 'cwd', 'projectPath', 'branch', 'bucket', 'status', 'verdictAt', 'actionKind', 'actionLabel', 'recommendation', 'goal', 'progressSummary', 'lastActivity', 'lastAgentOutputAt', 'agentOutputAt', 'lastPtyActivity', 'progressUpdatedAt', 'runtimeWork', 'runtime_work', 'wait', 'approvalAttention']) {
        if (card[key] != null) copy[key] = card[key];
      }
      const bounded = boundedAuthorityFields(card);
      if (bounded) {
        for (const key of AUTHORITY_CARD_KEYS) {
          if (Object.hasOwn(bounded, key)) copy[key] = bounded[key];
        }
      }
      if (origin === 'restore' && Object.hasOwn(copy, 'model_observation_health')) {
        copy.model_observation_health = restoreOriginHealth(copy.model_observation_health, copy.model_owner);
      }
      if (copy.model_state == null) copy.model_state = copy.modelState || card.meta?.model_state || null;
      const worktree = normalizeCachedWorktreeStatus(card.worktreeStatus || card.worktree || card.meta?.worktreeStatus);
      if (worktree) copy.worktreeStatus = worktree;
      if (Array.isArray(card.evidence)) copy.evidence = card.evidence.slice(0, 5).map((item) => String(item || '')).filter(Boolean);
      if (card.capabilities && typeof card.capabilities === 'object') copy.capabilities = {
        terminalControl: card.capabilities.terminalControl === true,
        terminalInput: card.capabilities.terminalInput === true,
        canSendEscape: card.capabilities.canSendEscape === true,
        structuredTranscript: card.capabilities.structuredTranscript === true,
        promptNavigation: card.capabilities.promptNavigation || '',
      };
      return copy;
    }
    // ── Detail transcript cache
    // ───────────────────────────────────────────────────────────────────────────
    // The v1 key stored `{version:1, updatedAt, sessions:[{sessionId, updatedAt, title, messages}]}` with
    // rows that kept only role/text/time. A row rendered from it misclassified (a `context_note`
    // peer note painted as the owner's own prompt) because the classifier reads fields v1 dropped. The v2
    // entry is `{sessionId, etag, savedAt, windowSig, messages}`; the normalizer below keeps every field
    // the classifier, the turn renderer and the fold read. v1 is deleted and never read again.
    const DETAIL_TIMELINE_V1_KEY = 'detailTimeline.v1';
    const DETAIL_TIMELINE_V2_KEY = 'detailTimeline.v2';
    // The fields a cached row must keep so it renders exactly like the server row it came from.
    //   – classification: public/js/core/message-origin.js reads kind/type (:216-218), automation and
    //     metadata.automation (:220-224), provenanceLabel and metadata.provenanceLabel (:267-272) and
    //     provenance (:317-347); app.js mobileReviewRole (:9651-9658) reads role/eventType/data.type.
    //   – grouping: public/js/message-renderer/init/03.js buildTurns reads turnId (:158,167),
    //     historyIndex/messageIndex (:150-155) and stableKey (:159); 02-functions.js `_fallbackTurnId`
    //     (:289-296) reads stableKey/recordKey/id/ids.messageId/parentUuid.
    //   – the fold: public/js/core/turn-activity-fold.js reads type/record.kind (:113), record.final
    //     (:115), record.createdAtMs (:96), record.timestamp (:98) and record.stableKey (:149).
    //   – row key / de-dup: app.js timelineMessageKey (:8528-8538) reads uuid/eventId/parentUuid;
    //     timelineSequenceValue (:8563-8571) reads message_index/messageIndex/index/seq/sequence.
    // `automation`/`provenanceLabel` are the only nested keys copied, and `metadata` is bounded to those
    // same two keys (the size bound) — no unbounded nested object can reach storage.
    const TIMELINE_MESSAGE_COPY_KEYS = Object.freeze([
      'kind', 'provenance', 'automation', 'provenanceLabel', 'eventType',
      'uuid', 'eventId', 'parentUuid', 'turnId', 'recordKey', 'stableKey',
      'message_index', 'messageIndex', 'index', 'seq', 'sequence', 'historyIndex',
      'createdAtMs', 'final', 'agentLabel', 'roleLabel', 'source',
    ]);
    const TIMELINE_METADATA_KEYS = Object.freeze(['automation', 'provenanceLabel']);
    /**
     * The classes that must never reach the cache — the optimistic phone row, the projected
     * live-activity row, the provisional final reply, and the live terminal tail (the same four
     * app.js:9724 flags on its ranking path). Normalizing them to null keeps every write path honest.
     */
    function isUnpersistableTimelineMessage(item) {
      if (!item || typeof item !== 'object') return true;
      if (dependencies.isOptimisticPhoneTimelineMessage?.(item)) return true;
      if (item.liveActivity === true) return true;
      const meta = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
      if (meta.provisional === true || item.provisional === true) return true;
      return String(item.source || meta.source || '').indexOf('terminal-tail') >= 0;
    }
    function normalizeCachedTimelineMessage(item) {
      if (isUnpersistableTimelineMessage(item)) return null;
      const text = String(dependencies.messageText?.(item) || '').trim();
      if (!text || dependencies.shouldSuppressTimelineMessage?.(item, text)) return null;
      const data = item.data && typeof item.data === 'object' ? item.data : {};
      const role = dependencies.mobileReviewRole?.(item) || 'assistant';
      const rawTimestamp = dependencies.timelineTimestampRaw?.(item);
      const maxText = Number(limits.detailCacheMaxTextChars) || 12000;
      // `type` is the SERVER's own value (item.type ?? item.kind ?? role), never the role.
      const copy = { role, type: item.type ?? item.kind ?? role, text: text.length > maxText ? `${text.slice(0, maxText)}\n...[cached preview truncated]` : text };
      // The server's raw timestamp, or ABSENT — the v1 normalizer's `new Date()` is what stamped
      // three cached cards with the same "now" and let rows collapse. A row with no timestamp gets none.
      if (rawTimestamp != null && rawTimestamp !== '') copy.timestamp = rawTimestamp;
      for (const key of TIMELINE_MESSAGE_COPY_KEYS) {
        const value = item[key] ?? data[key];
        if (value != null && value !== '') copy[key] = value;
      }
      if (Array.isArray(item.stableKeys) && item.stableKeys.length) copy.stableKeys = item.stableKeys.map(String);
      const meta = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
      const boundedMetadata = {};
      for (const key of TIMELINE_METADATA_KEYS) {
        if (meta[key] != null) boundedMetadata[key] = meta[key];
      }
      if (Object.keys(boundedMetadata).length) copy.metadata = boundedMetadata;
      return copy;
    }
    function persistSessionSnapshot() {
      const captured = capture();
      if (!captured) return false;
      const allSessions = (state.sessions || []).filter((card) => !card?._placeholder).map(normalizeCachedSessionCard).filter(Boolean);
      const maxSessions = Number(limits.sessionCacheMaxSessions) || 500;
      const sessions = allSessions.slice(0, maxSessions);
      const complete = sessions.length === allSessions.length;
      return write(captured, 'sessionSnapshot.v1', JSON.stringify({
        updatedAt: Date.now(), generatedAt: state.standupGeneratedAt || '',
        revision: complete ? (state.standupRevision || '') : '', complete,
        totalSessions: allSessions.length, sessions, activeSessionId: state.activeSession?.id || '',
        // The serving machine's OWN identity rides the cache beside the rows. Restoring it
        // is what lets the very FIRST paint after a return name this machine instead of falling back
        // to "This computer" while the incremental standup read is still in flight.
        self: state.standupSelf || null,
      }));
    }
    function clearSessionSnapshotCache() {
      const captured = capture();
      if (!captured) return false;
      remove(captured, 'sessionSnapshot.v1');
      remove(captured, DETAIL_TIMELINE_V1_KEY);
      remove(captured, DETAIL_TIMELINE_V2_KEY);
      if (!current(captured)) return false;
      state.standupRevision = '';
      state.standupGeneratedAt = '';
      state.sessionsFromCache = false;
      state.cacheBlockedByAuth = false;
      return true;
    }
    // v1 is deleted at first access and never read. The namespaced key goes through the lease
    // store; the BARE key covers a build that wrote before the private-lease namespacing existed.
    let legacyTimelinePurged = false;
    function purgeLegacyDetailTimeline() {
      if (legacyTimelinePurged) return;
      const captured = capture();
      if (!captured) return;
      legacyTimelinePurged = true;
      remove(captured, DETAIL_TIMELINE_V1_KEY);
      try { globalThis.localStorage?.removeItem?.(DETAIL_TIMELINE_V1_KEY); } catch { /* expected: a bare-storage removal may be denied in private mode */ }
    }
    function readDetailTimelineCache() {
      purgeLegacyDetailTimeline();
      const result = read(DETAIL_TIMELINE_V2_KEY);
      if (!result) return { sessions: [] };
      try {
        const parsed = JSON.parse(result.value || 'null');
        if (!current(result.captured) || !parsed || typeof parsed !== 'object') return { sessions: [] };
        return { ...parsed, sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [] };
      } catch { return { sessions: [] }; }
    }
    /** One session's cached entry `{etag, savedAt, windowSig, messages}`, or null. */
    function readDetailTimelineEntry(sessionId) {
      const id = String(sessionId || '').trim();
      if (!id) return null;
      const entry = readDetailTimelineCache().sessions.find((item) => String(item?.sessionId || '') === id);
      if (!entry || typeof entry !== 'object') return null;
      return {
        etag: entry.etag == null ? null : String(entry.etag),
        savedAt: Number(entry.savedAt) || 0,
        windowSig: entry.windowSig == null ? '' : String(entry.windowSig),
        messages: Array.isArray(entry.messages) ? entry.messages : [],
      };
    }
    function writeDetailTimelineCache(cache) {
      const captured = capture();
      if (!captured) return false;
      const maxSessions = Number(limits.detailCacheMaxSessions) || 40;
      let sessions = Array.isArray(cache?.sessions) ? cache.sessions.slice(0, maxSessions) : [];
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (!current(captured)) return false;
        if (write(captured, DETAIL_TIMELINE_V2_KEY, JSON.stringify({ version: 2, updatedAt: Date.now(), sessions }))) return true;
        if (sessions.length <= 1) return false;
        sessions = sessions.slice(0, Math.max(1, Math.floor(sessions.length / 2)));
      }
      return false;
    }
    // The write failed even after halving. Drop THIS session's entry so an older transcript can
    // never be painted later; if the container itself cannot be rewritten (a quota failure blocks
    // every setItem), drop the whole key — removal is what still works, and a stale entry is worse
    // than no entry.
    function removeDetailTimelineEntry(captured, id) {
      const result = read(DETAIL_TIMELINE_V2_KEY);
      if (result && result.captured.lease === captured.lease) {
        try {
          const parsed = JSON.parse(result.value || 'null');
          const sessions = (Array.isArray(parsed?.sessions) ? parsed.sessions : []).filter((entry) => String(entry?.sessionId || '') !== id);
          if (write(captured, DETAIL_TIMELINE_V2_KEY, JSON.stringify({ version: 2, updatedAt: Date.now(), sessions }))) return true;
        } catch { /* expected: malformed cache — fall through to a full removal */ }
      }
      return remove(captured, DETAIL_TIMELINE_V2_KEY);
    }
    function persistDetailTimelineSnapshot(sessionId, messages = [], options = {}) {
      purgeLegacyDetailTimeline();
      const captured = capture();
      if (!captured) return false;
      const id = String(sessionId || '').trim();
      if (!id) return false;
      // The entry's stamp. A caller that passes no third argument keeps working (etag null).
      const opts = options && typeof options === 'object' ? options : {};
      const etag = opts.etag == null ? null : String(opts.etag);
      const windowSig = opts.windowSig == null ? '' : String(opts.windowSig);
      const maxMessages = Number(limits.detailCacheMaxMessages) || 80;
      const durableMessages = (dependencies.durableTranscriptMessages?.(messages) || [])
        .filter((message) => !message?._fromDetailCache).slice(-maxMessages).map(normalizeCachedTimelineMessage).filter(Boolean);
      if (!durableMessages.length || !current(captured)) return false;
      const now = Date.now();
      const ageMax = Number(limits.detailCacheMaxAgeMs) || 7 * 24 * 60 * 60 * 1000;
      const cacheRead = read(DETAIL_TIMELINE_V2_KEY);
      if (!cacheRead || cacheRead.captured.lease !== captured.lease) return false;
      let old = { sessions: [] };
      try { old = JSON.parse(cacheRead.value || 'null') || old; } catch { /* expected: malformed cache is treated as empty */ }
      if (!current(captured)) return false;
      const sessions = (Array.isArray(old.sessions) ? old.sessions : [])
        .filter((entry) => String(entry?.sessionId || '') !== id)
        .filter((entry) => { const age = now - Number(entry?.savedAt || 0); return Number.isFinite(age) && age >= 0 && age <= ageMax; });
      sessions.unshift({ sessionId: id, etag, savedAt: now, windowSig, messages: durableMessages });
      const ok = writeDetailTimelineCache({ sessions });
      if (!ok) removeDetailTimelineEntry(captured, id);
      return ok;
    }
    function restoreDetailTimelineSnapshot(card, opts = {}) {
      purgeLegacyDetailTimeline();
      const captured = capture();
      const id = String(card?.id || '').trim();
      if (!captured || !id) return { restored: false, etag: null };
      const cacheRead = read(DETAIL_TIMELINE_V2_KEY);
      if (!cacheRead || cacheRead.captured.lease !== captured.lease || !current(captured)) return { restored: false, etag: null };
      let cache;
      try { cache = JSON.parse(cacheRead.value || 'null'); } catch { return { restored: false, etag: null }; }
      if (!current(captured)) return { restored: false, etag: null };
      const entry = (Array.isArray(cache?.sessions) ? cache.sessions : []).find((item) => String(item?.sessionId || '') === id);
      if (!entry) return { restored: false, etag: null };
      const age = Date.now() - Number(entry.savedAt || 0);
      const maxAge = Number(limits.detailCacheMaxAgeMs) || 7 * 24 * 60 * 60 * 1000;
      if (!Number.isFinite(age) || age < 0 || age > maxAge) return { restored: false, etag: null };
      const messages = (Array.isArray(entry.messages) ? entry.messages : []).map(normalizeCachedTimelineMessage).filter(Boolean).map((message) => ({ ...message, _fromDetailCache: true }));
      if (!messages.length || !current(captured)) return { restored: false, etag: null };
      dependencies.renderMessages?.(messages, { forceBottom: opts.forceBottom !== false, persist: false });
      if (!current(captured)) return { restored: false, etag: null };
      return { restored: true, etag: entry.etag == null ? null : String(entry.etag) };
    }
    function restoreSessionSnapshot() {
      const result = read('sessionSnapshot.v1');
      if (!result) return false;
      let parsed;
      try { parsed = JSON.parse(result.value || 'null'); } catch { return false; }
      if (!current(result.captured)) return false;
      const now = Date.now();
      const age = now - Number(parsed?.updatedAt || 0);
      const maxAge = Number(limits.sessionCacheMaxAgeMs) || 7 * 24 * 60 * 60 * 1000;
      if (!Number.isFinite(age) || age < 0 || age > maxAge) return false;
      // The RESTORE origin: the same normalizer, told that this is a snapshot read rather than a save.
      const sessions = Array.isArray(parsed?.sessions)
        ? parsed.sessions.map((session) => normalizeCachedSessionCard(session, 'restore')).filter(Boolean) : [];
      if (!sessions.length || !current(result.captured)) return false;
      state.sessions = sessions.map((session) => ({ ...session, _fromCachedSnapshot: true }));
      // The cached serving-machine identity comes back with the rows, so the first paint
      // (before the return's own standup read answers) already names THIS machine. A cache written
      // before this field existed has no `self`: keep whatever the app already knows rather than blanking it.
      if (parsed.self && typeof parsed.self === 'object') state.standupSelf = parsed.self;
      const freshAge = Number(limits.sessionCacheFreshAgeMs) || 12 * 60 * 60 * 1000;
      const cacheFresh = age <= freshAge;
      state.standupRevision = parsed.complete === false || !cacheFresh ? '' : String(parsed.revision || '');
      state.standupGeneratedAt = String(parsed.generatedAt || '');
      state.sessionsLoaded = false;
      state.sessionsFromCache = true;
      state.cacheBlockedByAuth = false;
      if (!current(result.captured)) return false;
      dependencies.setConnection?.('stale', 'Cached');
      dependencies.render?.();
      return current(result.captured);
    }

    return Object.freeze({ normalizeCachedWorktreeStatus, normalizeCachedSessionCard, normalizeCachedTimelineMessage, dismissedStatusCardEntries, saveDismissedStatusCards, loadDismissedStatusCards,
      persistSessionSnapshot, clearSessionSnapshotCache, readDetailTimelineCache, writeDetailTimelineCache,
      readDetailTimelineEntry, persistDetailTimelineSnapshot, restoreDetailTimelineSnapshot, restoreSessionSnapshot });
  }

  function createTimelineThumbnailCache(options = {}) {
    const getLease = options.getLease || (() => null), isCurrent = options.isCurrent || (() => false);
    const verifyCurrent = options.verifyCurrent || (async () => false), fetcher = options.fetch || globalThis.fetch;
    const URLApi = options.URL || URL, documentRef = options.document || null, maxEntries = Number(options.maxEntries) || 32;
    const maxBytes = Number(options.maxBytes) || 64 * 1024 * 1024, maxItemBytes = Number(options.maxItemBytes) || 12 * 1024 * 1024;
    const cacheable = options.cacheable || (() => false), canonical = options.canonicalize || ((value) => String(value || ''));
    const entries = new Map(); let bytes = 0;
    const current = (lease, entry) => Boolean(lease && isCurrent(lease) && (!entry || entries.get(entry.originalSrc) === entry));
    function refreshImages(entry, lease) {
      if (!current(lease, entry) || !entry.objectUrl) return;
      documentRef?.querySelectorAll?.('.msg-image-attachment img[data-ctm-original-src]').forEach((img) => {
        if (!current(lease, entry)) return;
        if (canonical(img.dataset.ctmOriginalSrc || img.getAttribute('src') || '') !== entry.originalSrc) return;
        if (img.getAttribute('src') !== entry.objectUrl) img.setAttribute('src', entry.objectUrl);
        img.dataset.ctmThumbnailCached = '1';
      });
    }
    function prune() {
      const oldest = Array.from(entries.values()).sort((a, b) => a.lastUsed - b.lastUsed);
      for (const entry of oldest) {
        if (entries.size <= maxEntries && bytes <= maxBytes) break;
        if (entry.status === 'loading') continue;
        entries.delete(entry.originalSrc);
        if (entry.objectUrl) {
          documentRef?.querySelectorAll?.('img[src]').forEach((img) => { if (img.getAttribute('src') === entry.objectUrl) img.removeAttribute('src'); });
          try { URLApi.revokeObjectURL(entry.objectUrl); } catch { /* expected: an evicted object URL may already be revoked */ }
        }
        bytes = Math.max(0, bytes - (entry.bytes || 0));
      }
    }
    function ensure(raw) {
      const lease = getLease();
      if (!current(lease)) return null;
      const key = canonical(raw);
      if (!key || !cacheable(key)) return null;
      let entry = entries.get(key);
      if (!entry) { entry = { originalSrc: key, objectUrl: '', bytes: 0, status: 'idle', promise: null, controller: null, lastUsed: Date.now(), lastError: '' }; entries.set(key, entry); }
      entry.lastUsed = Date.now();
      if (entry.objectUrl || entry.promise) return entry;
      entry.lease = lease; entry.status = 'loading'; entry.controller = new AbortController();
      const controller = entry.controller;
      entry.promise = (async () => {
        try {
          if (await verifyCurrent(lease) !== true || !current(lease, entry)) return null;
          const response = await fetcher(key, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal });
          if (!current(lease, entry) || await verifyCurrent(lease) !== true || !current(lease, entry)) return null;
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const blob = await response.blob();
          if (!current(lease, entry) || await verifyCurrent(lease) !== true || !current(lease, entry)) return null;
          if (!blob || !String(blob.type || '').startsWith('image/')) throw new Error('not_image');
          if (blob.size > maxItemBytes) throw new Error('image_too_large');
          const objectUrl = URLApi.createObjectURL(blob);
          if (!current(lease, entry)) { try { URLApi.revokeObjectURL(objectUrl); } catch { /* expected: stale blob URL is revoked immediately */ } return null; }
          entry.objectUrl = objectUrl; entry.bytes = blob.size || 0; entry.status = 'ready'; bytes += entry.bytes; prune(); refreshImages(entry, lease);
          return current(lease, entry) ? entry : null;
        } catch (err) {
          if (!current(lease, entry)) return null;
          entry.status = 'error'; entry.lastError = err?.message || 'thumbnail_cache_failed'; return null;
        } finally {
          if (current(lease, entry) && entry.controller === controller) { entry.promise = null; entry.controller = null; }
        }
      })();
      return entry;
    }
    function dispose() {
      const urls = new Set();
      const keys = new Set(entries.keys());
      entries.forEach((entry) => { entry.controller?.abort(); if (entry.objectUrl) urls.add(entry.objectUrl); });
      entries.clear(); bytes = 0;
      documentRef?.querySelectorAll?.('img[src],img[data-ctm-original-src]').forEach((img) => {
        if (urls.has(img.getAttribute('src')) || keys.has(canonical(img.dataset.ctmOriginalSrc || ''))) {
          img.removeAttribute('src'); delete img.dataset.ctmOriginalSrc; delete img.dataset.ctmThumbnailCached;
        }
      });
      urls.forEach((url) => { try { URLApi.revokeObjectURL(url); } catch { /* expected: a retired object URL may already be revoked */ } });
    }
    return Object.freeze({ ensure, dispose, snapshot: () => Array.from(entries.values()).map((entry) => ({ originalSrc: entry.originalSrc,
      status: entry.status, bytes: entry.bytes || 0, cached: !!entry.objectUrl, lastError: entry.lastError || '' })) });
  }

  return { createMobilePrivateCache, createTimelineThumbnailCache };
});
