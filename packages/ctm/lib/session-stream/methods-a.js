// @a4-section session-stream/methods-a mode=class (56 members of class SessionStream) -- moved verbatim from ../session-stream.js (V lines 251-1404) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let INITIAL_TAIL_BYTES, INITIAL_TAIL_MAX_CHUNKS, MAX_TEXT_LEN, PROMPT_CACHE_TEXT_LIMIT,
  REPORTABLE_ACTIVITY_REASONS, STANDUP_RECENT_TURN_LIMIT, canonicalToolName, claudeUserRowShape,
  codexMessageFromEntry, codexStructuredMessageFromEntry, createCodexUserDeduper, crypto, decorateStreamEvent,
  eventTimestampMs, extractText, extractToolResults, extractToolUses, forEachAsyncSliced, fsp,
  isSubagentTranscriptPath, messageStableId, nativeCodexWorkspaceActivity, path, positiveInteger,
  runInputLatencySpan, scheduledWakeLib, stripBase64Blobs, toolInputSummary, transcriptCursorSourceId,
  translateProviderRecord, truncateText, userRowKind, v2SourceFingerprint;
srv.$mirrors({
  INITIAL_TAIL_BYTES: (v) => { INITIAL_TAIL_BYTES = v; },
  INITIAL_TAIL_MAX_CHUNKS: (v) => { INITIAL_TAIL_MAX_CHUNKS = v; }, MAX_TEXT_LEN: (v) => { MAX_TEXT_LEN = v; },
  PROMPT_CACHE_TEXT_LIMIT: (v) => { PROMPT_CACHE_TEXT_LIMIT = v; },
  REPORTABLE_ACTIVITY_REASONS: (v) => { REPORTABLE_ACTIVITY_REASONS = v; },
  STANDUP_RECENT_TURN_LIMIT: (v) => { STANDUP_RECENT_TURN_LIMIT = v; },
  canonicalToolName: (v) => { canonicalToolName = v; }, claudeUserRowShape: (v) => { claudeUserRowShape = v; },
  codexMessageFromEntry: (v) => { codexMessageFromEntry = v; },
  codexStructuredMessageFromEntry: (v) => { codexStructuredMessageFromEntry = v; },
  createCodexUserDeduper: (v) => { createCodexUserDeduper = v; }, crypto: (v) => { crypto = v; },
  decorateStreamEvent: (v) => { decorateStreamEvent = v; }, eventTimestampMs: (v) => { eventTimestampMs = v; },
  extractText: (v) => { extractText = v; }, extractToolResults: (v) => { extractToolResults = v; },
  extractToolUses: (v) => { extractToolUses = v; }, forEachAsyncSliced: (v) => { forEachAsyncSliced = v; },
  fsp: (v) => { fsp = v; }, isSubagentTranscriptPath: (v) => { isSubagentTranscriptPath = v; },
  messageStableId: (v) => { messageStableId = v; },
  nativeCodexWorkspaceActivity: (v) => { nativeCodexWorkspaceActivity = v; }, path: (v) => { path = v; },
  positiveInteger: (v) => { positiveInteger = v; }, runInputLatencySpan: (v) => { runInputLatencySpan = v; },
  scheduledWakeLib: (v) => { scheduledWakeLib = v; }, stripBase64Blobs: (v) => { stripBase64Blobs = v; },
  toolInputSummary: (v) => { toolInputSummary = v; },
  transcriptCursorSourceId: (v) => { transcriptCursorSourceId = v; },
  translateProviderRecord: (v) => { translateProviderRecord = v; }, truncateText: (v) => { truncateText = v; },
  userRowKind: (v) => { userRowKind = v; }, v2SourceFingerprint: (v) => { v2SourceFingerprint = v; },
});
srv.$members(() => class a4$Members {
// @a4-prelude-end

  start() {
    if (this._stopped) return;
    if (this._jsonlWatcher) {
      this._jsonlWatcher.on('file-new', this._onFileNew);
      this._jsonlWatcher.on('file-change', this._onFileChange);
    }
  }

  stop() {
    this._stopped = true;
    if (this._jsonlWatcher) {
      this._jsonlWatcher.off('file-new', this._onFileNew);
      this._jsonlWatcher.off('file-change', this._onFileChange);
    }
    for (const timer of this._summaryTimers.values()) clearTimeout(timer);
    this._summaryTimers.clear();
    this._readPending.clear();
    this._summaryPageCache.clear();
    if (this._readProgress) this._readProgress.clear();
  }

  // --- Public API ---

  /** Get recent events from ring buffer */
  getRecentEvents(sessionId, limit = 50) {
    const st = this._state.get(sessionId);
    if (!st) return [];
    return st.ring.slice(-limit);
  }

  /**
   * Get summary with two-layer merge: ring buffer (hot) + row-store DB (warm).
   * Returns legacy fields plus structured intent/progress for hovercards.
   */
  getSummary(sessionId, turns = 3) {
    const st = this._state.get(sessionId);
    if (!st) return null;

    // Layer 1: Extract turns from ring buffer
    const ringTurns = [];
    for (let i = st.ring.length - 1; i >= 0 && ringTurns.length < turns; i--) {
      const evt = st.ring[i];
      // A context note is not a prompt — it must never appear as a summary turn.
      if (evt.type === 'user' && evt.data && evt.data.kind === 'context_note') continue;
      if (evt.type === 'user' || evt.type === 'assistant') {
        ringTurns.unshift({ role: evt.type, text: evt.data.text, timestamp: evt.timestamp });
      }
    }

    // Layer 2: resolve the durable conversation row used by the Conversation
    // tab. Cheap prompt columns are always considered; the larger messages JSON
    // is parsed when the hot ring is incomplete or older than the durable row.
    const dbRow = this._dbConversationRowForSummary(sessionId);
    const dbTurns = this._shouldLoadDbTurnsForSummary(ringTurns, turns, dbRow)
      ? this._dbTurnsForSummary(sessionId, Math.max(turns, STANDUP_RECENT_TURN_LIMIT), dbRow)
      : [];
    const mergedTurns = this._mergeTurns(ringTurns, dbTurns).slice(-Math.max(turns, STANDUP_RECENT_TURN_LIMIT));

    // Build one prompt ledger from hot prompt cache + durable user turns. This
    // is the single freshness source for lastPrompt, currentTask, and AI-summary
    // staleness checks.
    const dbPromptEntries = this._dbPromptEntriesForSummary(sessionId, dbRow);
    if (dbPromptEntries.length && dbRow?.last_user_content
        && !dbPromptEntries.some((entry) => this._promptText(entry) === this._cleanUserText(dbRow.last_user_content))) {
      st.userPromptCache = (st.userPromptCache || [])
        .filter((entry) => this._promptText(entry) !== this._cleanUserText(dbRow.last_user_content));
    }
    let promptEntries = this._mergePromptEntries(
      st.userPromptCache || [],
      dbPromptEntries,
      this._promptEntriesFromTurns(mergedTurns)
    );

    let lastPromptEntry = promptEntries[promptEntries.length - 1] || null;
    // displayPrompt: a content-rich pick used when no LLM summary is ready
    // yet. Skips ack-only prompts ("yes", "go ahead", "/cmd ok") that have
    // no informational value about what the session is doing.
    let displayPromptEntry = this._pickContentRichPromptEntry(promptEntries) || lastPromptEntry;
    if (!lastPromptEntry) {
      for (let i = mergedTurns.length - 1; i >= 0; i--) {
        // The fallback prompt pick skips machine rows too — a program update is never the session's "latest prompt".
        if (mergedTurns[i].role === 'user' && mergedTurns[i].text && mergedTurns[i].kind !== 'context_note' && (!mergedTurns[i].provenance || mergedTurns[i].provenance === 'human')) {
          const cleaned = this._cleanUserText(mergedTurns[i].text);
          if (cleaned) {
            lastPromptEntry = this._promptEntry(cleaned, mergedTurns[i].timestamp || 0);
            if (!displayPromptEntry && this._isContentRich(cleaned)) displayPromptEntry = lastPromptEntry;
            break;
          }
        }
      }
    }

    if (!displayPromptEntry) displayPromptEntry = lastPromptEntry;
    if (promptEntries.length) {
      st.userPromptCache = promptEntries.slice(-10);
      promptEntries = st.userPromptCache;
    }
    const promptSnapshot = this._promptCacheSnapshotFromEntries(promptEntries);
    const latestPrompt = this._buildPromptPayload(lastPromptEntry);
    const displayPrompt = this._buildPromptPayload(displayPromptEntry);
    const summaryRecord = this._usableSummary(st.cachedSummary);
    const aiSummary = this._buildAiSummary(st.cachedSummary, summaryRecord, promptSnapshot, sessionId);
    const currentTask = this._buildCurrentTask(aiSummary, latestPrompt, displayPrompt);
    const summary = aiSummary.text || (st.cachedSummary?.model === 'fallback' ? st.cachedSummary.text : null);
    const intent = this._buildIntent(currentTask, displayPromptEntry, lastPromptEntry);
    const progress = this._buildProgress(st, intent);
    const recentTurns = this._standupRecentTurns(mergedTurns);
    if (aiSummary.status === 'fallback' || aiSummary.status === 'stale' || aiSummary.status === 'rejected') {
      this._maybeRetryFallbackSummary(sessionId, st);
    }

    return {
      sessionId,
      ctmSessionId: st.ctmSessionId,
      status: this._computeStatus(st),
      summary,
      summarySource: summaryRecord?.model || null,
      lastPrompt: this._promptText(lastPromptEntry),
      displayPrompt: this._promptText(displayPromptEntry),
      latestPrompt,
      aiSummary,
      currentTask,
      intent,
      progress,
      recentTurns,
      turnCount: mergedTurns.length,
      lastActivity: st.lastActivity,
    };
  }

  /** Get current status string */
  getStatus(sessionId) {
    const st = this._state.get(sessionId);
    if (!st) return 'unknown';
    return this._computeStatus(st);
  }

  /** Latest self-scheduled wake for a session, or null. Keyed by agent id (like getStatus). */
  getScheduledWake(sessionId) {
    const st = this._state.get(sessionId);
    return st && st.scheduledWake ? st.scheduledWake : null;
  }

  /** Get all session statuses */
  getAllStatuses() {
    const result = [];
    for (const [sessionId, st] of this._state) {
      result.push({
        sessionId,
        ctmSessionId: st.ctmSessionId,
        status: this._computeStatus(st),
        lastActivity: st.lastActivity,
        eventCount: st.ring.length,
      });
    }
    return result;
  }

  getReadProgress(sessionId) {
    if (!this._readProgress) return null;
    const requested = String(sessionId || '');
    const agentSessionId = this._state.has(requested)
      ? requested
      : this._ctmToAgent.get(requested);
    if (!agentSessionId) return null;
    const progress = this._readProgress.get(agentSessionId);
    if (!progress) return null;
    const now = this._readProgressConfig.now();
    return {
      ...progress,
      recent: progress.active === true
        || (progress.lastSliceAt > 0
          && now - progress.lastSliceAt <= this._readProgressConfig.recentMs),
    };
  }

  clearReadProgress(sessionId) {
    if (!this._readProgress) return false;
    const requested = String(sessionId || '');
    const agentSessionId = this._state.has(requested)
      ? requested
      : this._ctmToAgent.get(requested) || requested;
    return this._readProgress.delete(agentSessionId);
  }

  /**
   * The CURRENT linked native source for a CTM <-> provider pair, or null.
   *
   * This is the stream's OWN source authority — the mapping and state it actually tailed. It is
   * deliberately narrow: it exposes only the mapping/source this instance already holds, performs
   * no filesystem or DB access, never guesses a path, and allocates no cache, owner or model field.
   * A caller must still verify the physical bytes itself; this only answers "which file is the
   * live link for this pair right now". A child/worker thread is not the root native thread's
   * mapping, so it can never overwrite the parent's link through this view.
   */
  getLinkedSource(ctmSessionId, providerSessionId) {
    const ctm = String(ctmSessionId || '');
    const provider = String(providerSessionId || '');
    if (!ctm || !provider) return null;
    const mappedProvider = this._ctmToAgent.get(ctm);
    if (!mappedProvider || String(mappedProvider) !== provider) return null;
    const st = this._state.get(provider);
    if (!st) return null;
    if (String(st.ctmSessionId || '') !== ctm) return null;
    const filePath = st.jsonlPath;
    if (typeof filePath !== 'string' || !filePath) return null;
    return Object.freeze({ ctmSessionId: ctm, providerSessionId: provider, filePath });
  }

  async requestDiagnosticRead(sessionId) {
    if (!this._readProgress) return false;
    const requested = String(sessionId || '');
    const agentSessionId = this._state.has(requested)
      ? requested
      : this._ctmToAgent.get(requested);
    const st = agentSessionId ? this._state.get(agentSessionId) : null;
    if (!st?.jsonlPath) return false;
    await this._readAndProcess(agentSessionId, st.jsonlPath, {
      drain: true,
      rememberStat: true,
    });
    return true;
  }

  /** Subscribe to a specific session's events. Returns unsubscribe fn. */
  subscribe(sessionId, cb) {
    const eventName = `session:${sessionId}`;
    this.on(eventName, cb);
    return () => this.off(eventName, cb);
  }

  /** Subscribe to all session events. Returns unsubscribe fn. */
  subscribeAll(cb) {
    this.on('event', cb);
    return () => this.off('event', cb);
  }

  /** Signal PTY activity for a CTM session */
  feedPtyActivity(ctmSessionId) {
    const agentId = this._ctmToAgent.get(ctmSessionId);
    if (!agentId) return;
    const st = this._state.get(agentId);
    if (!st) return;
    const now = Date.now();
    const oldStatus = this._computeStatus(st);
    st.lastPtyActivity = now;
    st.lastActivity = now;
    const newStatus = this._computeStatus(st);
    if (oldStatus !== newStatus) {
      this._emitStatus(agentId, st, oldStatus, newStatus, 'pty-activity');
    }
  }

  /** Register CTM <-> agent session mapping */
  linkSession(ctmSessionId, agentSessionId, jsonlPath) {
    const previousAgentId = ctmSessionId ? this._ctmToAgent.get(ctmSessionId) : null;
    if (previousAgentId && previousAgentId !== agentSessionId) {
      const previousState = this._state.get(previousAgentId);
      if (previousState && previousState.ctmSessionId === ctmSessionId) {
        previousState.ctmSessionId = null;
      }
    }
    this._ctmToAgent.set(ctmSessionId, agentSessionId);
    let st = this._state.get(agentSessionId);
    if (!st) {
      st = this._createSessionState(agentSessionId, ctmSessionId, jsonlPath);
      this._state.set(agentSessionId, st);
    } else {
      st.ctmSessionId = ctmSessionId;
      if (jsonlPath) st.jsonlPath = jsonlPath;
    }
    // Perform initial read to populate the hot ring buffer. Existing/restored
    // sessions can have hundreds of MB of durable JSONL history; durable history
    // lives in DB/cache, while SessionStream only needs the live tail.
    if (jsonlPath) {
      const initial = !this._tailer.hasCursor(jsonlPath);
      this._readAndProcess(agentSessionId, jsonlPath, { drain: true, rememberStat: true, initial }).catch(() => {});
    }
    this.emit('link', { ctmSessionId, agentSessionId, jsonlPath });
  }

  /** Clean up on session exit */
  removeSession(agentSessionId) {
    const st = this._state.get(agentSessionId);
    if (!st) return;
    const ctmSessionId = st.ctmSessionId;
    // Emit final status
    const oldStatus = this._computeStatus(st);
    if (oldStatus !== 'exited') {
      this._emitStatus(agentSessionId, st, oldStatus, 'exited', 'session-exit');
    }
    // Clean up
    if (st.jsonlPath) this._tailer.removeCursor(st.jsonlPath);
    if (st.ctmSessionId) this._ctmToAgent.delete(st.ctmSessionId);
    const timer = this._summaryTimers.get(agentSessionId);
    if (timer) { clearTimeout(timer); this._summaryTimers.delete(agentSessionId); }
    this._summaryPageCache.delete(agentSessionId);
    if (ctmSessionId) this._summaryPageCache.delete(ctmSessionId);
    this.clearReadProgress(agentSessionId);
    this._state.delete(agentSessionId);
    this.emit('unlink', { ctmSessionId, agentSessionId });
  }

  /** Get the set of actively tracked session IDs */
  getTrackedSessions() {
    return [...this._state.keys()];
  }

  /** Run reconciliation: stat all tracked files, read if changed */
  async reconcile(opts = {}) {
    const maxSessions = positiveInteger(opts.maxSessions, 12);
    const maxChunksPerSession = positiveInteger(opts.maxChunksPerSession, 4);
    const tracked = [...this._state.entries()]
      .filter(([, st]) => !!st.jsonlPath)
      .sort(([a], [b]) => String(a).localeCompare(String(b)));
    if (!tracked.length) {
      this._reconcileCursor = 0;
      return { checked: 0, total: 0, partial: false };
    }

    const start = Math.min(this._reconcileCursor, Math.max(0, tracked.length - 1));
    const end = Math.min(start + maxSessions, tracked.length);
    const batch = tracked.slice(start, end);
    this._reconcileCursor = end >= tracked.length ? 0 : end;

    let checked = 0;
    let changed = 0;
    for (const [agentId, st] of batch) {
      checked++;
      try {
        const stat = await fsp.stat(st.jsonlPath);
        if (stat.size !== st.lastKnownSize || stat.mtimeMs !== st.lastKnownMtime) {
          changed++;
          await this._readAndProcess(agentId, st.jsonlPath, {
            drain: true,
            rememberStat: true,
            maxChunks: maxChunksPerSession,
          });
        }
      } catch {}
      await new Promise(resolve => setImmediate(resolve));
    }
    return { checked, changed, total: tracked.length, partial: this._reconcileCursor !== 0 };
  }

  /** Clean up stale non-CTM sessions inactive for longer than maxAge */
  cleanStale(maxAgeMs = 30 * 60 * 1000) {
    const now = Date.now();
    let cleaned = 0;
    for (const [agentId, st] of this._state) {
      if (st.ctmSessionId) continue; // Skip CTM-linked sessions
      if (now - st.lastActivity > maxAgeMs) {
        this.removeSession(agentId);
        cleaned++;
      }
    }
    return cleaned;
  }

  // --- Internal ---

  _createSessionState(agentSessionId, ctmSessionId, jsonlPath) {
    return {
      agentSessionId,
      ctmSessionId: ctmSessionId || null,
      jsonlPath: jsonlPath || null,
      ring: [],
      userPromptCache: [],  // Last 10 cleaned user text prompts (survives ring buffer churn)
      codexUserDeduper: createCodexUserDeduper(),
      seq: 0,
      lastActivity: 0,
      lastPtyActivity: 0,
      lastJsonlActivity: 0,
      lastAssistantParent: null,
      toolNames: new Map(),
      nativeToolNames: Object.create(null),
      cachedSummary: null,
      lastSummaryAttempt: 0,
      lastKnownSize: 0,
      lastKnownMtime: 0,
    };
  }

  _handleFileNew({ filePath, sessionId }) {
    if (this._stopped) return;
    // Only track if this session is already linked or if it matches a CTM session
    let st = this._state.get(sessionId);
    if (!st) {
      // Check if any CTM session is waiting for this
      for (const [ctmId, session] of this._sessions) {
        if (session._claudeSessionId === sessionId) {
          st = this._createSessionState(sessionId, ctmId, filePath);
          this._state.set(sessionId, st);
          this._ctmToAgent.set(ctmId, sessionId);
          break;
        }
      }
    }
    if (st && !st.jsonlPath) st.jsonlPath = filePath;
    if (st) this._readAndProcess(sessionId, filePath, { drain: true, rememberStat: true }).catch(() => {});
  }

  _handleFileChange({ filePath, sessionId }) {
    if (this._stopped) return;
    const st = this._state.get(sessionId);
    if (!st) return;
    this._readAndProcess(sessionId, filePath, { drain: true, rememberStat: true }).catch(() => {});
  }

  async _readAndProcess(agentSessionId, filePath, opts = {}) {
    const key = filePath || agentSessionId;
    if (this._readInFlight.has(key)) {
      this._readPending.set(key, {
        agentSessionId,
        filePath,
        opts: { ...opts, drain: true, rememberStat: true, initial: false },
      });
      return this._readInFlight.get(key);
    }

    const promise = this._drainReadQueue(key, agentSessionId, filePath, opts)
      .finally(() => {
        this._readInFlight.delete(key);
      });
    this._readInFlight.set(key, promise);
    return promise;
  }

  async _drainReadQueue(key, agentSessionId, filePath, opts = {}) {
    let next = { agentSessionId, filePath, opts };
    while (next) {
      await this._readAndProcessOnce(next.agentSessionId, next.filePath, next.opts);
      next = this._readPending.get(key) || null;
      this._readPending.delete(key);
    }
  }

  async _primeInitialCursor(filePath) {
    if (!filePath || this._tailer.hasCursor(filePath)) return;
    // Seed at a real complete-line boundary: a raw `size - INITIAL_TAIL_BYTES` offset lands
    // mid-line and would fabricate a record/offset from a truncated line.
    if (typeof this._tailer.primeTailCursor === 'function') {
      try { await this._tailer.primeTailCursor(filePath, INITIAL_TAIL_BYTES); } catch {}
      return;
    }
    try {
      const stat = await fsp.stat(filePath);
      const offset = Math.max(0, stat.size - INITIAL_TAIL_BYTES);
      this._tailer.resetCursor(filePath, offset);
    } catch {}
  }

  async _readAndProcessOnce(agentSessionId, filePath, opts = {}) {
    if (opts.initial) await this._primeInitialCursor(filePath);
    const readProgress = this._beginReadProgress(agentSessionId, filePath);
    const slicedDrain = opts.drain && this._streamSlice.enabled;
    try {
      const entries = opts.drain
        ? await this._tailer.readAvailable(filePath, {
            ...opts,
            maxChunks: opts.initial ? INITIAL_TAIL_MAX_CHUNKS : opts.maxChunks,
            ...(slicedDrain ? {
              sliceMs: this._streamSlice.sliceMs,
              collectEntries: false,
              onSlice: async (batch) => {
                this._noteReadProgressSlice(readProgress, filePath, batch.length);
                if (batch.length === 0) return;
                const currentState = this._state.get(agentSessionId);
                if (!currentState) return;
                await this._processEntriesSliced(agentSessionId, currentState, batch);
              },
            } : {}),
          })
        : await this._tailer.readIncremental(filePath);
      const st = this._state.get(agentSessionId);
      if (!st) return;

      if (!slicedDrain) this._noteReadProgressSlice(readProgress, filePath, entries.length);
      if (opts.rememberStat) await this._rememberFileStat(st, filePath);
      if (entries.length === 0 || slicedDrain) return;

      if (this._streamSlice.enabled) {
        await this._processEntriesSliced(agentSessionId, st, entries);
        return;
      }
      // Rollback lane: retain the parent single-span synchronous dispatch.
      runInputLatencySpan('stream:process-entry', () => {
        for (const entry of entries) {
          this._processEntry(agentSessionId, st, entry);
        }
      }, { context: () => ({ entries: entries.length }) });
    } finally {
      this._finishReadProgress(readProgress);
    }
  }

  _beginReadProgress(agentSessionId, filePath) {
    if (!this._readProgress) return null;
    if (!this._readProgress.has(agentSessionId)
      && this._readProgress.size >= this._readProgressConfig.maxEntries) {
      const oldest = this._readProgress.keys().next().value;
      if (oldest !== undefined) this._readProgress.delete(oldest);
    }
    const now = this._readProgressConfig.now();
    const prior = this._readProgress.get(agentSessionId);
    const progress = {
      agentSessionId,
      ctmSessionId: this._state.get(agentSessionId)?.ctmSessionId || null,
      file: path.basename(String(filePath || '')),
      cursor: this._tailer.getCursor?.(filePath)?.offset || 0,
      chunksProcessed: Number(prior?.chunksProcessed || 0),
      entriesProcessed: Number(prior?.entriesProcessed || 0),
      active: true,
      activeToken: `read-${++this._readProgressSeq}`,
      startedAt: now,
      lastSliceAt: Number(prior?.lastSliceAt || 0),
      completedAt: 0,
    };
    this._readProgress.delete(agentSessionId);
    this._readProgress.set(agentSessionId, progress);
    return progress;
  }

  _noteReadProgressSlice(progress, filePath, entryCount) {
    if (!progress) return;
    progress.cursor = this._tailer.getCursor?.(filePath)?.offset || progress.cursor;
    progress.chunksProcessed += 1;
    progress.entriesProcessed += Math.max(0, Number(entryCount) || 0);
    progress.lastSliceAt = this._readProgressConfig.now();
  }

  _finishReadProgress(progress) {
    if (!progress) return;
    progress.active = false;
    progress.completedAt = this._readProgressConfig.now();
  }

  async _processEntriesSliced(agentSessionId, st, entries) {
    await forEachAsyncSliced(entries, (entry) => {
      runInputLatencySpan('stream:process-entry', () => {
        this._processEntry(agentSessionId, st, entry);
      }, { context: () => ({ entries: 1 }) });
    }, {
      now: this._streamSlice.now,
      yieldTick: this._streamSlice.yieldTick,
      sliceMs: this._streamSlice.sliceMs,
      shouldStop: () => this._state.get(agentSessionId) !== st,
    });
  }

  async _rememberFileStat(st, filePath) {
    try {
      const stat = await fsp.stat(filePath);
      const cursor = this._tailer.getCursor(filePath);
      st.lastKnownSize = cursor && cursor.offset < stat.size ? cursor.offset : stat.size;
      st.lastKnownMtime = stat.mtimeMs;
    } catch {}
  }

  _markJsonlActivity(st, timestampMs) {
    const ts = Number.isFinite(timestampMs) ? timestampMs : Date.now();
    st.lastActivity = Math.max(st.lastActivity || 0, ts);
    st.lastJsonlActivity = Math.max(st.lastJsonlActivity || 0, ts);
    return ts;
  }

  _processEntry(agentSessionId, st, entry, provenance) {
    // A complete JSONL line is not necessarily an object: the legacy parsed shape returns `null`,
    // primitives and arrays as parsed. Reading `.type` off `null` would throw and drop every later
    // native completion in the same drained batch, so non-object lines are simply not display rows.
    if (entry === null || typeof entry !== 'object') return;
    // The narrow native workspace-activity side channel runs BEFORE
    // the display/message filters and never carries command text, output, environment or the
    // raw provider payload.
    // Every read route (sliced drain, ordinary readIncremental, and the sliceEnabled=false
    // rollback lane) resolves its provenance through the SAME reader-owned lookup, so the
    // metadata stays out-of-band and no route can silently lose it.
    this._emitWorkspaceActivity(agentSessionId, st, entry,
      provenance || this._tailer.getRecordProvenance?.(entry) || null);
    if (this._processCodexEntry(agentSessionId, st, entry)) return;
    this._emitProviderWorkEvents('claude', agentSessionId, st, entry);

    if (entry.type === 'user' && entry.message?.role === 'user') {
      const timestamp = eventTimestampMs(entry);
      const content = entry.message.content;
      let text = extractText(content);
      const toolResults = extractToolResults(content);
      for (const result of toolResults) {
        this._appendToolEvent(agentSessionId, st, {
          type: 'tool_result', toolCallId: result.id, text: result.text, isError: result.isError,
          timestamp, source: 'claude-jsonl',
        });
      }
      if (toolResults.length && !text) return;
      // The durable store keeps a compaction row for these two flags, not a
      // context note — so the live lane emits NO user event for them.
      if (entry.isCompactSummary === true || entry.isVisibleInTranscriptOnly === true) return;
      // The SAME shape function the durable parser calls decides the
      // verdict, the stored kind and the visible text — an open tab and a reload agree.
      const shape = claudeUserRowShape(entry, text);
      if (!shape) return;
      text = shape.text;
      if (text.length > MAX_TEXT_LEN) text = text.slice(0, MAX_TEXT_LEN) + `...truncated (${text.length} chars)`;

      const evt = decorateStreamEvent({
        type: 'user',
        sessionId: agentSessionId,
        ctmSessionId: st.ctmSessionId,
        timestamp,
        seq: st.seq++,
        data: {
          text,
          kind: shape.kind,
          provenance: shape.provenance,
          contentBlocks: stripBase64Blobs(Array.isArray(content) ? content : [{ type: 'text', text }]),
          cwd: entry.cwd || undefined,
          gitBranch: entry.gitBranch || undefined,
          parentUuid: entry.uuid || undefined,
        },
      }, 'claude-jsonl');
      // data.parentUuid above is self-referential (entry.uuid) ONLY for turn-grouping.
      // The durable user row is stored as plain text with NO parentUuid → its stable id
      // is the WEAK tier w:user:<ts>:<hash>. Stamp the live id from {role,text,timestamp}
      // (omit parentUuid) so it lands on the SAME weak tier and converges with the durable
      // copy — otherwise the live event would derive p:user:<uuid> and never match.
      try {
        const sid = messageStableId({ role: 'user', text, timestamp });
        if (sid) evt.id = sid;
      } catch {}
      st.ring.push(evt);
      if (st.ring.length > this._ringSize) st.ring.shift();
      this._markJsonlActivity(st, timestamp);
      this._emitEvent(agentSessionId, evt);
      // Cache meaningful user prompts separately (survives ring buffer churn from tool_results).
      // Only a HUMAN row is a prompt — a context note must never become the
      // session's "last prompt" in the sidebar summary or the LLM summarizer input.
      if (text && shape.kind === 'user_prompt') this._cacheUserPrompt(agentSessionId, st, text, timestamp);

    } else if (entry.type === 'assistant' && entry.message?.role === 'assistant') {
      const timestamp = eventTimestampMs(entry);
      const content = entry.message.content;
      if (!Array.isArray(content)) return;
      let text = extractText(content);
      if (text.length > MAX_TEXT_LEN) text = text.slice(0, MAX_TEXT_LEN) + `...truncated (${text.length} chars)`;
      const toolUses = extractToolUses(content);
      const sched = scheduledWakeLib.parseScheduledWake(content, timestamp);
      if (sched) st.scheduledWake = sched;
      const parentUuid = entry.parentUuid || undefined;

      // Deduplication: same parentUuid = streaming update
      if (parentUuid && parentUuid === st.lastAssistantParent) {
        // Find and replace last assistant event with this parentUuid
        for (let i = st.ring.length - 1; i >= 0; i--) {
          if (st.ring[i].type === 'assistant' && st.ring[i].data.parentUuid === parentUuid) {
            st.ring[i] = decorateStreamEvent({
              ...st.ring[i],
              timestamp,
              data: {
                text,
                contentBlocks: stripBase64Blobs(content),
                model: entry.model || undefined,
                toolUses: toolUses.length ? toolUses : undefined,
                parentUuid,
              },
            }, 'claude-jsonl');
            this._markJsonlActivity(st, timestamp);
            this._emitEvent(agentSessionId, { ...st.ring[i], _update: true }, 'event:update');
            this._appendClaudeToolUses(agentSessionId, st, content, timestamp);
            return;
          }
        }
      }

      st.lastAssistantParent = parentUuid;
      const evt = decorateStreamEvent({
        type: 'assistant',
        sessionId: agentSessionId,
        ctmSessionId: st.ctmSessionId,
        timestamp,
        seq: st.seq++,
        data: {
          text,
          contentBlocks: stripBase64Blobs(content),
          model: entry.model || undefined,
          toolUses: toolUses.length ? toolUses : undefined,
          parentUuid,
        },
      }, 'claude-jsonl');
      st.ring.push(evt);
      if (st.ring.length > this._ringSize) st.ring.shift();

      // Update status based on tool use
      const oldStatus = this._computeStatus(st);
      this._markJsonlActivity(st, timestamp);
      this._emitEvent(agentSessionId, evt);
      this._appendClaudeToolUses(agentSessionId, st, content, timestamp);
      const newStatus = this._computeStatus(st);
      if (oldStatus !== newStatus) {
        this._emitStatus(agentSessionId, st, oldStatus, newStatus, 'jsonl-event');
      }

    } else if (entry.type === 'tool_result') {
      const timestamp = eventTimestampMs(entry);
      const content = entry.message?.content;
      let text = extractText(content || '');
      const resultBlock = extractToolResults(content)[0];
      if (text.length > MAX_TEXT_LEN) text = text.slice(0, MAX_TEXT_LEN) + `...truncated (${text.length} chars)`;
      this._appendToolEvent(agentSessionId, st, {
        type: 'tool_result',
        toolCallId: entry.tool_use_id || entry.toolUseId || resultBlock?.id || '',
        text: resultBlock?.text || text,
        isError: resultBlock?.isError || entry.is_error === true,
        timestamp,
        source: 'claude-jsonl',
        contentBlocks: stripBase64Blobs(Array.isArray(content) ? content : []),
      });
    }
  }

  _appendClaudeToolUses(agentSessionId, st, content, timestamp) {
    for (const tool of extractToolUses(content)) {
      this._appendToolEvent(agentSessionId, st, {
        type: 'tool_use', toolCallId: tool.id, toolName: tool.name,
        inputSummary: toolInputSummary(tool.input), timestamp, source: 'claude-jsonl',
      });
    }
  }

  _appendToolEvent(agentSessionId, st, {
    type, toolCallId, toolName = '', inputSummary = '', text = '', isError = false,
    timestamp = Date.now(), source = 'jsonl', contentBlocks,
  } = {}) {
    const cleanId = String(toolCallId || '').trim();
    if (type === 'tool_use' && cleanId) {
      const existing = st.ring.find((event) => event.type === 'tool_use' && event.toolCallId === cleanId);
      if (existing) return existing;
    }
    const knownName = cleanId ? st.toolNames.get(cleanId) : '';
    const name = canonicalToolName(toolName || knownName || 'Tool');
    if (type === 'tool_use' && cleanId) {
      st.toolNames.set(cleanId, name);
      while (st.toolNames.size > this._ringSize) st.toolNames.delete(st.toolNames.keys().next().value);
    }
    const evt = decorateStreamEvent({
      type,
      sessionId: agentSessionId,
      ctmSessionId: st.ctmSessionId,
      timestamp,
      seq: st.seq++,
      toolCallId: cleanId,
      toolName: name,
      data: {
        toolCallId: cleanId,
        toolName: name,
        inputSummary,
        text,
        isError,
        ...(contentBlocks ? { contentBlocks } : {}),
      },
    }, source);
    st.ring.push(evt);
    if (st.ring.length > this._ringSize) st.ring.shift();
    if (type === 'tool_result' && cleanId) st.toolNames.delete(cleanId);
    this._markJsonlActivity(st, timestamp);
    this._emitEvent(agentSessionId, evt);
    return evt;
  }

  _assistantTextKey(text) {
    const normalized = String(text || '').replace(/\s+/g, ' ').trim();
    if (!normalized) return '';
    return crypto.createHash('sha1').update(normalized).digest('hex');
  }

  _hasRecentAssistantText(st, text) {
    const key = this._assistantTextKey(text);
    if (!key || !st || !Array.isArray(st.ring)) return false;
    for (let i = st.ring.length - 1, seen = 0; i >= 0 && seen < 20; i--) {
      const evt = st.ring[i];
      if (evt?.type !== 'assistant') continue;
      seen++;
      if (this._assistantTextKey(evt.data?.text || evt.text || '') === key) return true;
    }
    return false;
  }

  _appendCodexAssistantEvent(agentSessionId, st, { timestamp, text, data = {}, source = 'codex-jsonl' }) {
    const oldStatus = this._computeStatus(st);
    const evt = decorateStreamEvent({
      type: 'assistant',
      sessionId: agentSessionId,
      ctmSessionId: st.ctmSessionId,
      timestamp,
      seq: st.seq++,
      data: {
        text,
        contentBlocks: [{ type: 'text', text }],
        ...data,
      },
    }, source);
    st.ring.push(evt);
    if (st.ring.length > this._ringSize) st.ring.shift();
    this._markJsonlActivity(st, timestamp);
    this._emitEvent(agentSessionId, evt);
    const newStatus = this._computeStatus(st);
    if (oldStatus !== newStatus) {
      this._emitStatus(agentSessionId, st, oldStatus, newStatus, 'codex-jsonl-event');
    }
    return evt;
  }

  _processCodexEntry(agentSessionId, st, entry) {
    this._emitProviderWorkEvents('codex', agentSessionId, st, entry);
    if (entry?.type === 'event_msg' && entry.payload?.type === 'task_complete' && entry.payload.last_agent_message) {
      const timestamp = eventTimestampMs(entry);
      const rawText = String(entry.payload.last_agent_message || '').trim();
      const text = rawText.length > MAX_TEXT_LEN ? rawText.slice(0, MAX_TEXT_LEN) + `...truncated (${rawText.length} chars)` : rawText;
      if (text && !this._hasRecentAssistantText(st, text)) {
        this._appendCodexAssistantEvent(agentSessionId, st, {
          timestamp,
          text,
          data: {
            finalSource: 'task_complete',
            turnId: entry.payload.turn_id || '',
            durationMs: entry.payload.duration_ms || 0,
          },
        });
      }
      const evt = decorateStreamEvent({
        type: 'turn_complete',
        sessionId: agentSessionId,
        ctmSessionId: st.ctmSessionId,
        timestamp,
        seq: st.seq++,
        data: {
          text,
          turnId: entry.payload.turn_id || '',
          durationMs: entry.payload.duration_ms || 0,
        },
      }, 'codex-jsonl');
      // Do not append this lifecycle event to the ring buffer. The assistant
      // text above is the replayable summary anchor; this event exists for
      // Codex terminal recovery subscribers.
      this._emitEvent(agentSessionId, evt);
      return true;
    }

    const structured = codexStructuredMessageFromEntry(entry);
    const structuredItems = Array.isArray(structured) ? structured : (structured ? [structured] : []);
    let handledTool = false;
    for (const item of structuredItems) {
      const metadata = item?.metadata || {};
      if (metadata.kind === 'tool_call' || metadata.kind === 'shell' || metadata.kind === 'patch') {
        const toolName = metadata.kind === 'shell' ? 'Shell'
          : metadata.kind === 'patch' ? 'Patch' : metadata.tool;
        this._appendToolEvent(agentSessionId, st, {
          type: 'tool_use', toolCallId: metadata.callId, toolName,
          inputSummary: metadata.argsPreview || metadata.command || (metadata.files || []).join(', '),
          timestamp: eventTimestampMs(entry), source: 'codex-jsonl',
        });
        handledTool = true;
      } else if (metadata.kind === 'tool_result') {
        this._appendToolEvent(agentSessionId, st, {
          type: 'tool_result', toolCallId: metadata.callId, toolName: metadata.tool,
          text: item.text, isError: metadata.isError === true,
          timestamp: eventTimestampMs(entry), source: 'codex-jsonl',
        });
        handledTool = true;
      }
    }
    if (handledTool) return true;

    const msg = codexMessageFromEntry(entry);
    if (!msg) return false;

    if (msg.role === 'user') {
      if (!st.codexUserDeduper) st.codexUserDeduper = createCodexUserDeduper();
      if (!st.codexUserDeduper.remember(msg.text, msg.timestamp)) return true;
      const timestamp = eventTimestampMs({ timestamp: msg.timestamp });
      // codexMessageFromEntry already computed the verdict (lib/session-history.js
      // codexMessageFromEntry) — the live lane stamps it, it never re-classifies. Absent
      // provenance fails closed to a harness note, never a human prompt.
      const provenance = String(msg.provenance || '');
      const evt = decorateStreamEvent({
        type: 'user',
        sessionId: agentSessionId,
        ctmSessionId: st.ctmSessionId,
        timestamp,
        seq: st.seq++,
        data: {
          text: msg.text.length > MAX_TEXT_LEN ? msg.text.slice(0, MAX_TEXT_LEN) + `...truncated (${msg.text.length} chars)` : msg.text,
          kind: userRowKind(provenance),
          provenance: provenance || 'harness_context',
          contentBlocks: [{ type: 'text', text: msg.text }],
        },
      }, 'codex-jsonl');
      st.ring.push(evt);
      if (st.ring.length > this._ringSize) st.ring.shift();
      this._markJsonlActivity(st, timestamp);
      this._emitEvent(agentSessionId, evt);
      // Only a human row is a prompt.
      if (provenance === 'human') this._cacheUserPrompt(agentSessionId, st, msg.text, timestamp);
      return true;
    }

    if (msg.role === 'assistant') {
      const timestamp = eventTimestampMs({ timestamp: msg.timestamp });
      const text = msg.text.length > MAX_TEXT_LEN ? msg.text.slice(0, MAX_TEXT_LEN) + `...truncated (${msg.text.length} chars)` : msg.text;
      this._appendCodexAssistantEvent(agentSessionId, st, { timestamp, text });
      return true;
    }

    return false;
  }

  _emitProviderWorkEvents(provider, agentSessionId, st, record) {
    const translated = translateProviderRecord(provider, record, {
      index: 0,
      toolNames: st.nativeToolNames || (st.nativeToolNames = Object.create(null)),
      subagents: st.nativeSubagents || (st.nativeSubagents = Object.create(null)),
      subagentOwners: st.nativeSubagentOwners || (st.nativeSubagentOwners = Object.create(null)),
    });
    for (const event of translated) {
      if (event.type !== 'work.updated' && event.type !== 'subagent.updated') continue;
      this.emit('provider-event', {
        provider,
        ctmSessionId: st.ctmSessionId,
        agentSessionId,
        event,
      });
    }
  }

  /**
   * Project one native Codex `CommandExecution` completion into the
   * narrow workspace-activity side channel.
   *
   * The actor role comes from the stream's own source lineage (a subagent rollout is a
   * subagent), never from model-supplied data, and the payload thread must be this tab's
   * provider session. Emitted BEFORE the display/message filters; the envelope carries the
   * executor path and byte provenance only — never command text, output, environment or the raw
   * provider payload.
   */
  _emitWorkspaceActivity(agentSessionId, st, entry, provenance) {
    if (!provenance || !Number.isSafeInteger(provenance.byteStart)) return;
    const filePath = st.jsonlPath || '';
    // Native attribution requires the reader's own proof: the opened descriptor and the canonical
    // path agreed on both sides of the read, and the fingerprint input is a real inode. A legacy
    // injected test double has neither and is deliberately NOT native authority.
    if (provenance.identityVerified !== true) return;
    if (!Number.isInteger(provenance.ino) || provenance.ino <= 0) return;
    const sourceId = transcriptCursorSourceId('codex', agentSessionId, filePath);
    const activityProvenance = {
      byteStart: provenance.byteStart, byteEnd: provenance.byteEnd,
      sourceId,
      // The proof itself must TRAVEL with the envelope: the server re-checks it and passes it to
      // the runtime, which refuses any record whose attribution was not proven. Omitting it here
      // silently rejected every real native completion.
      identityVerified: true,
      // The canonical transcript the bytes were read from — the server compares THIS to the
      // session's live stream path; the executor cwd is not a source identity.
      sourceFilePath: provenance.sourceFilePath || filePath,
      ino: provenance.ino,
      // The verified reader's own size for this generation (never a later path stat).
      sourceSize: Number.isSafeInteger(provenance.sourceSize) ? provenance.sourceSize : null,
      sourceFingerprint: v2SourceFingerprint('codex', sourceId, { ino: provenance.ino }),
      readerId: provenance.readerId || null,
      resetSerial: Number.isSafeInteger(provenance.resetSerial) ? provenance.resetSerial : null,
      sourceResetReason: provenance.sourceResetReason || null,
    };
    const result = nativeCodexWorkspaceActivity(entry, {
      providerSessionId: agentSessionId,
      actorId: agentSessionId,
      // A child/subagent transcript can add history but can never displace its parent's
      // foreground selection.
      actorRole: isSubagentTranscriptPath(filePath) ? 'subagent' : 'foreground',
      sourceId,
      sourceEpoch: null,
      byteStart: provenance.byteStart,
      byteEnd: provenance.byteEnd,
    });
    if (!result.activity) {
      // Normal irrelevant records are not errors; only a record that LOOKS like a completed
      // execution yet cannot be resolved is a bounded diagnostic. Repeated identical
      // dispositions for one session are coalesced.
      if (!REPORTABLE_ACTIVITY_REASONS.has(result.reason)) return;
      const prior = this._workspaceActivityRejections.get(agentSessionId);
      if (prior === result.reason) return;
      this._workspaceActivityRejections.set(agentSessionId, result.reason);
      if (this._workspaceActivityRejections.size > 64) {
        this._workspaceActivityRejections.delete(this._workspaceActivityRejections.keys().next().value);
      }
      this.emit('workspace-activity-rejected', {
        provider: 'codex', agentSessionId, ctmSessionId: st.ctmSessionId,
        reason: result.reason, byteStart: provenance.byteStart, byteEnd: provenance.byteEnd, sourceId,
      });
      return;
    }
    this.emit('workspace-activity', {
      provider: 'codex',
      agentSessionId,
      ctmSessionId: st.ctmSessionId,
      providerSessionId: agentSessionId,
      activity: result.activity,
      provenance: { ...result.provenance, ...activityProvenance },
    });
  }

  _emitEvent(agentSessionId, evt, eventName = 'event') {
    this.emit(eventName, evt);
    this.emit(`session:${agentSessionId}`, evt);
  }

  _emitStatus(agentSessionId, st, oldStatus, newStatus, reason) {
    const statusEvt = {
      sessionId: agentSessionId,
      ctmSessionId: st.ctmSessionId,
      oldStatus,
      newStatus,
      reason,
      timestamp: Date.now(),
      lastActivity: st.lastActivity || 0,
      lastPtyActivity: st.lastPtyActivity || 0,
      lastJsonlActivity: st.lastJsonlActivity || 0,
    };
    this.emit('status', statusEvt);
  }

  _cacheUserPrompt(agentSessionId, st, text, timestamp) {
    const cleaned = this._cleanUserText(text);
    if (!cleaned) return;
    st.userPromptCache.push(this._promptEntry(cleaned, timestamp));
    if (st.userPromptCache.length > 10) st.userPromptCache.shift();
    this._debounceSummary(agentSessionId, st);
  }

  _promptEntry(text, timestamp = 0) {
    const cleaned = truncateText(text, PROMPT_CACHE_TEXT_LIMIT);
    if (!cleaned) return null;
    return {
      text: cleaned,
      timestamp: Number.isFinite(timestamp) ? timestamp : 0,
    };
  }

  _promptText(entry) {
    if (!entry) return '';
    return typeof entry === 'string' ? entry : (entry.text || '');
  }

  _promptTimestamp(entry) {
    if (!entry || typeof entry === 'string') return 0;
    return Number.isFinite(entry.timestamp) ? entry.timestamp : 0;
  }

  _promptEntryKey(entry) {
    const text = this._promptText(entry);
    if (!text) return '';
    return `${this._promptTimestamp(entry) || 0}\u0000${text}`;
  }

  _buildPromptPayload(entry) {
    const text = this._promptText(entry);
    const timestamp = this._promptTimestamp(entry);
    return {
      text: text || null,
      timestamp,
      isContentRich: this._isContentRich(text),
    };
  }

  _promptCacheSnapshotFromEntries(entries) {
    const normalizedEntries = (entries || [])
      .filter(entry => this._promptText(entry))
      .map(entry => ({
        text: this._promptText(entry),
        timestamp: this._promptTimestamp(entry),
      }));
    const prompts = normalizedEntries.map(entry => entry.text);
    const latestEntry = normalizedEntries[normalizedEntries.length - 1] || null;
    return {
      entries: normalizedEntries,
      prompts,
      latestEntry,
      latestText: latestEntry?.text || '',
      latestTimestamp: latestEntry?.timestamp || 0,
      promptCount: prompts.length,
      promptHash: this._promptCacheHash(prompts),
    };
  }

  _promptCacheSnapshot(st) {
    return this._promptCacheSnapshotFromEntries(st?.userPromptCache || []);
  }

  _dbConversationRowForSummary(sessionId) {
    if (!this._dbModule || typeof this._dbModule.getSessionRowMetadata !== 'function') return null;
    try {
      const sourceIds = typeof this._dbModule.getSessionConversationSourceIds === 'function'
        ? this._dbModule.getSessionConversationSourceIds(sessionId, { includeCtmFallback: true })
        : [sessionId];
      // Prefer the blob-free meta row — the summary path only parses `messages` when the
      // hot ring is incomplete (lazy via _dbMessagesForRow), so pulling the multi-MB blob
      // here on every broadcast is pure waste on the main loop.
      const fetchRow = (id) => this._dbModule.getSessionRowMetadata(id);
      return sourceIds
        .map(sourceId => fetchRow(sourceId))
        .find(row => row && (row.last_user_content || row.messages_len || row.messages || row.first_message)) || null;
    } catch {
      return null;
    }
  }

  _dbRowTimestamp(row) {
    if (!row || typeof row !== 'object') return 0;
    for (const value of [row.imported_at, row.updated_at, row.session_created_at]) {
      const ms = value ? Date.parse(String(value)) : 0;
      if (Number.isFinite(ms) && ms > 0) return ms;
    }
    return 0;
  }

  // Resolve summary messages only from an already-present compatibility blob.
  // Metadata rows intentionally omit the retired blob; durable summaries hydrate
  // through _dbRecentMessagesBounded's async page loader instead of a full row
  // materialization on the main thread.
  _dbMessagesForRow(row) {
    if (!row || typeof row !== 'object') return null;
    // Memoize per row so the prompt-entries and turns paths share one read per
    // getSummary.
    if (Object.prototype.hasOwnProperty.call(row, '_lazyMessages')) return row._lazyMessages;
    row._lazyMessages = typeof row.messages === 'string' && row.messages && row.messages !== '[]'
      ? row.messages
      : null;
    return row._lazyMessages;
  }

  _latestTurnTimestamp(turns) {
    let latest = 0;
    for (const turn of Array.isArray(turns) ? turns : []) {
      const ts = Number(turn?.timestamp || 0);
      if (Number.isFinite(ts) && ts > latest) latest = ts;
    }
    return latest;
  }

  _shouldLoadDbTurnsForSummary(ringTurns, turns, dbRow) {
    if (!dbRow || !(dbRow.messages_len || dbRow.messages)) return Array.isArray(ringTurns) ? ringTurns.length < turns : true;
    if (!Array.isArray(ringTurns) || ringTurns.length < turns) return true;
    const dbTimestamp = this._dbRowTimestamp(dbRow);
    const ringTimestamp = this._latestTurnTimestamp(ringTurns);
    return !!(dbTimestamp && (!ringTimestamp || dbTimestamp > ringTimestamp));
  }
// @a4-epilogue-begin
}, {
  proto: [
    'start', 'stop', 'getRecentEvents', 'getSummary', 'getStatus', 'getScheduledWake', 'getAllStatuses',
    'getReadProgress', 'clearReadProgress', 'getLinkedSource', 'requestDiagnosticRead', 'subscribe',
    'subscribeAll', 'feedPtyActivity', 'linkSession', 'removeSession', 'getTrackedSessions', 'reconcile',
    'cleanStale', '_createSessionState', '_handleFileNew', '_handleFileChange', '_readAndProcess',
    '_drainReadQueue', '_primeInitialCursor', '_readAndProcessOnce', '_beginReadProgress',
    '_noteReadProgressSlice', '_finishReadProgress', '_processEntriesSliced', '_rememberFileStat',
    '_markJsonlActivity', '_processEntry', '_appendClaudeToolUses', '_appendToolEvent', '_assistantTextKey',
    '_hasRecentAssistantText', '_appendCodexAssistantEvent', '_processCodexEntry', '_emitProviderWorkEvents',
    '_emitWorkspaceActivity', '_emitEvent', '_emitStatus', '_cacheUserPrompt', '_promptEntry', '_promptText',
    '_promptTimestamp', '_promptEntryKey', '_buildPromptPayload', '_promptCacheSnapshotFromEntries',
    '_promptCacheSnapshot', '_dbConversationRowForSummary', '_dbRowTimestamp', '_dbMessagesForRow',
    '_latestTurnTimestamp', '_shouldLoadDbTurnsForSummary',
  ],
  static: [],
  after: { proto: [
    '_dbPromptEntriesForSummary', '_summaryPageSignature', '_scheduleDbSummaryPage', '_awaitDbSummaryPage',
    '_dbRecentMessagesBounded', '_dbTurnsForSummary', '_mergeTurns', '_promptEntriesFromTurns',
    '_mergePromptEntries', '_promptCacheHash', '_standupRecentTurns', '_computeStatus', '_cleanUserText',
    '_stripLeadingAckPrefix', '_pickContentRichPromptEntry', '_pickContentRichPrompt', '_isContentRich',
    '_usableSummary', '_looksLikeRawPrompt', '_buildAiSummary', '_buildCurrentTask', '_buildIntent',
    '_buildProgress', '_progressLines', '_cleanProgressLine', '_isOperationalProgressLine', '_hasProgressVerb',
    '_looksLikeFutureStep', '_progressCandidateText', '_nextCandidateText', '_progressPhase',
    '_debounceSummary', '_maybeRetryFallbackSummary', '_generateSummary', '_buildSummaryInput',
    '_tryConfiguredSummary', '_tryOllamaSummary', '_fallbackSummary', '_sanitizeSummary',
  ], static: [] },
});
}; // @a4-epilogue-end
