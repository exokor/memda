'use strict';
const S = require('../state');
const toolEvent = require('../parts/01-tool-event');
const MAX_SNAPSHOT_TASKS = 80;



// The canonical tool-state machine is the single source of truth for tool id/name
// extraction and status transitions; this projection only shapes the WORK-bar task.
S.TS = require('../../../public/js/tool-state');
{ const __split_t = require('../../owner-mutation-disposition'); S.dispatchOwnerMutation = __split_t.dispatchOwnerMutation; }

// 'awaiting_permission' is active (the turn is alive, the tool just hasn't
// executed yet — it's blocked on the user's approval). Keeping it ACTIVE means
// the snapshot never retires it as "recently completed" while the user decides,
// and the WORK bar can show it DISTINCTLY from a tool that is actually running.
S.ACTIVE_STATUSES = new Set(['queued', 'running', 'stopping', 'awaiting_permission']);
S.TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'stopped', 'blocked', 'no_change', 'read_only']);
S.RECENT_COMPLETED_MS = 5 * 60 * 1000;

S.ACTIVE_TASK_STALE_MS = Math.max(10 * 60 * 1000, Number(process.env.CTM_RUNTIME_WORK_ACTIVE_STALE_MS) || 2 * 60 * 60 * 1000);
// A stop request that hasn't completed after this long is dead — the turn it
// targeted is gone. Without a shorter window a 'stopping' task counts as
// active forever and pins the work bar to "Stopping".
S.STOPPING_STALE_MS = 10 * 60 * 1000;

S.RuntimeWorkRegistry = class RuntimeWorkRegistry {
  // `readRuntimeTasks`
  // is an optional injected async reader — `(sessionId, {includeCompletedSince, limit}) =>
  // Promise<rows>` — that server.js wires to the read-pool op of the same shape as
  // `db.listRuntimeTasks`. When present, `hydrateSessionAsync` uses it instead of the
  // synchronous `this.db.listRuntimeTasks(...)` `_hydrateSession` falls back to. Left
  // unset (the default), every caller behaves exactly as before.
  constructor({ db, logger = console, now = toolEvent.nowDefault, readRuntimeTasks = null } = {}) {
    this.db = db || null;
    this.logger = logger;
    this.now = now;
    this.sessions = new Map();
    this.goalContinuations = new Map();
    this.goalProjections = new Map();
    this.lastPersistErrorAt = 0;
    this.readRuntimeTasks = typeof readRuntimeTasks === 'function' ? readRuntimeTasks : null;
    // Coalesces concurrent hydrateSessionAsync() calls for the same session (e.g. 'attach'
    // and 'subscribe' racing on the same connect burst) into one read-pool round trip.
    this._pendingAsyncHydrations = new Map();
  }

  setGoalProjection(sessionId, projection) {
    const cleanSessionId = String(sessionId || '').trim();
    if (!cleanSessionId || !projection || typeof projection !== 'object') return false;
    const incomingVersion = Number(projection.version);
    if (!Number.isSafeInteger(incomingVersion) || incomingVersion < 0) return false;
    const existing = this.goalProjections.get(cleanSessionId) || null;
    if (existing) {
      if (existing.goalId === projection.goalId && Number(existing.version) > incomingVersion) return false;
      if (existing.goalId === projection.goalId && Number(existing.version) === incomingVersion
          && Number(existing.interaction?.version || 0) >= Number(projection.interaction?.version || 0)) return false;
      if (existing.goalId !== projection.goalId
          && Number(existing.updatedAtMs || 0) >= Number(projection.updatedAtMs || 0)) return false;
    }
    this.goalProjections.set(cleanSessionId, projection);
    return true;
  }

  _sessionMap(sessionId) {
    const key = String(sessionId || '').trim();
    if (!key) return null;
    let map = this.sessions.get(key);
    if (!map) {
      map = new Map();
      this.sessions.set(key, map);
      this._hydrateSession(key, map);
    }
    return map;
  }

  _hydrateSession(sessionId, map) {
    if (!this.db || typeof this.db.listRuntimeTasks !== 'function') return;
    try {
      const rows = this.db.listRuntimeTasks(sessionId, {
        includeCompletedSince: this.now() - S.RECENT_COMPLETED_MS,
        limit: MAX_SNAPSHOT_TASKS,
      });
      this._populateMapFromRows(rows, map);
    } catch (err) {
      this._logPersistError('hydrate', err);
    }
  }

  _populateMapFromRows(rows, map) {
    for (const row of rows || []) {
      const task = toolEvent.normalizeDbTask(row);
      if (task?.taskId) map.set(task.taskId, task);
    }
  }

  // Async counterpart to `_sessionMap`'s lazy `_hydrateSession` — used by the
  // WS-message prewarm call site (server.js `_prewarmRuntimeWorkForWsMessage`) so the
  // synchronous `db.listRuntimeTasks(...).all()` never runs inside the WS request zone.
  // Idempotent: a session already present in `this.sessions` (hydrated, sync or async) is a
  // no-op. On `readRuntimeTasks` rejection (pool down/timeout/error) or when no async reader
  // is injected, falls back to the exact synchronous `_hydrateSession` path — identical to
  // today's behavior. Never throws.
  async hydrateSessionAsync(sessionId) {
    const cleanSessionId = String(sessionId || '').trim();
    if (!cleanSessionId) return;
    if (this.sessions.has(cleanSessionId)) return;
    const pending = this._pendingAsyncHydrations.get(cleanSessionId);
    if (pending) { await pending; return; }
    const run = (async () => {
      if (this.sessions.has(cleanSessionId)) return;
      if (this.readRuntimeTasks) {
        try {
          const rows = await this.readRuntimeTasks(cleanSessionId, {
            includeCompletedSince: this.now() - S.RECENT_COMPLETED_MS,
            limit: MAX_SNAPSHOT_TASKS,
          });
          if (this.sessions.has(cleanSessionId)) return; // lost the race to a sync hydrate
          const map = new Map();
          this._populateMapFromRows(rows, map);
          this.sessions.set(cleanSessionId, map);
          return;
        } catch (err) {
          this._logPersistError('hydrate-async', err);
          // fall through to the synchronous path below
        }
      }
      // No async reader injected, or it failed: this is exactly _sessionMap's existing
      // sync-hydrate behavior, just invoked eagerly instead of lazily.
      if (this.sessions.has(cleanSessionId)) return;
      const map = new Map();
      this.sessions.set(cleanSessionId, map);
      this._hydrateSession(cleanSessionId, map);
    })();
    this._pendingAsyncHydrations.set(cleanSessionId, run);
    try { await run; } finally { this._pendingAsyncHydrations.delete(cleanSessionId); }
  }

  _persist(task) {
    if (!this.db || typeof this.db.upsertRuntimeTask !== 'function') return;
    try {
      S.dispatchOwnerMutation(this.db, 'upsertRuntimeTask', [{
        taskId: task.taskId,
        ctmSessionId: task.ctmSessionId,
        agentSessionId: task.agentSessionId,
        turnId: task.turnId,
        kind: task.kind,
        label: task.label,
        status: task.status,
        foregroundState: task.foregroundState,
        provider: task.provider,
        model: task.model,
        toolName: task.toolName,
        summary: task.summary,
        inputPreview: task.inputPreview,
        outputRef: task.outputRef,
        controlCaps: task.controlCaps,
        workerScope: task.workerScope,
        startedAt: task.startedAt,
        updatedAt: task.updatedAt,
        completedAt: task.completedAt,
        metadata: task.metadata,
      }], 'runtime-work-persist');
    } catch (err) {
      this._logPersistError('persist', err);
    }
  }

  _logPersistError(action, err) {
    const now = this.now();
    if (now - this.lastPersistErrorAt < 30000) return;
    this.lastPersistErrorAt = now;
    try {
      this.logger.warn?.(`[runtime-work] ${action} failed: ${err?.message || err}`);
    } catch {}
  }

  _upsert(sessionId, task) {
    const map = this._sessionMap(sessionId);
    if (!map || !task?.taskId) return null;
    const existing = map.get(task.taskId) || {};
    const now = this.now();
    const merged = {
      ...existing,
      ...task,
      ctmSessionId: sessionId,
      startedAt: Number(existing.startedAt || task.startedAt || now) || now,
      updatedAt: Number(task.updatedAt || now) || now,
      controlCaps: Array.isArray(task.controlCaps)
        ? task.controlCaps
        : (Array.isArray(existing.controlCaps) ? existing.controlCaps : []),
      metadata: {
        ...(existing.metadata || {}),
        ...(task.metadata || {}),
      },
    };
    if (S.TERMINAL_STATUSES.has(merged.status) && !merged.completedAt) merged.completedAt = now;
    if (S.ACTIVE_STATUSES.has(merged.status)) merged.completedAt = 0;
    map.set(merged.taskId, merged);
    this._persist(merged);
    return toolEvent.taskPublicShape(merged);
  }

  startTurn({ sessionId, agentSessionId = '', turnId = '', prompt = '', provider = '', model = '', cwd = '', workerScope = 'memda-runtime' } = {}) {
    const cleanSessionId = String(sessionId || '').trim();
    if (!cleanSessionId) return null;
    const cleanTurnId = toolEvent.cleanText(turnId || `turn-${this.now()}`, 160);
    return this._upsert(cleanSessionId, {
      taskId: `${cleanSessionId}:turn:${cleanTurnId}`,
      agentSessionId,
      turnId: cleanTurnId,
      kind: 'turn',
      label: toolEvent.cleanText(prompt, 120) || 'Memda turn',
      status: 'running',
      foregroundState: 'foreground',
      provider,
      model,
      summary: 'Thinking',
      inputPreview: toolEvent.cleanText(prompt, 500),
      controlCaps: ['view', 'stop'],
      workerScope,
      metadata: { cwd },
    });
  }

  applyMemdaProgress({ sessionId, agentSessionId = '', turnId = '', event = {}, provider = '', model = '', workerScope = 'memda-runtime' } = {}) {
    const cleanSessionId = String(sessionId || '').trim();
    const cleanTurnId = toolEvent.cleanText(turnId, 160);
    if (!cleanSessionId || !event || typeof event !== 'object') return null;
    const type = String(event.type || '').toLowerCase();
    if (type === 'thinking') {
      return this._upsert(cleanSessionId, {
        taskId: `${cleanSessionId}:turn:${cleanTurnId || 'current'}`,
        agentSessionId,
        turnId: cleanTurnId,
        kind: 'turn',
        label: 'Memda turn',
        status: 'running',
        provider,
        model,
        summary: 'Thinking',
        controlCaps: ['view', 'stop'],
        workerScope,
      });
    }
    if (type === 'tool_call') {
      // Phantom-'tool' kill: a streaming provider can open a tool block with only
      // an id (no name yet). The canonical extractor returns '' for that bare
      // event — skip it so the WORK bar never shows an empty "tool"; the named
      // tool_call that follows (same id → same taskId) creates it cleanly.
      if (!S.TS.toolEventName(event)) return null;
      const name = toolEvent.toolEventName(event);
      const eventId = toolEvent.toolEventId(event, name);
      const taskId = `${cleanSessionId}:turn:${cleanTurnId || 'current'}:${eventId}`;
      const existing = this._sessionMap(cleanSessionId)?.get(taskId) || null;
      return this._upsert(cleanSessionId, {
        taskId,
        agentSessionId,
        turnId: cleanTurnId,
        kind: toolEvent.kindForTool(name),
        label: toolEvent.cleanText(event.summary || name, 140) || name,
        status: S.TS.toRegistryStatus(S.TS.nextStatus(existing?.status, event)),
        foregroundState: 'foreground',
        provider,
        model,
        toolName: name,
        summary: toolEvent.cleanText(event.summary || `Running ${name}`, 240),
        inputPreview: toolEvent.stableJsonPreview(event.input || event.args || event.parameters || '', 500),
        controlCaps: ['view'],
        workerScope,
        metadata: { eventId },
      });
    }
    // A tool blocked on the user's approval. Move its existing task (matched by
    // toolCallId) to a DISTINCT 'awaiting_permission' status so the WORK bar reads
    // "Awaiting approval: <cmd>" instead of an indistinguishable "Running" — the
    // core fix for "a parked command looks identical to a running one". Carries
    // permId so the bar can offer Approve/Deny without scrolling to the card.
    if (type === 'permission_request') {
      const name = toolEvent.toolEventName(event);
      const eventId = toolEvent.toolEventId(event, name);
      const taskId = `${cleanSessionId}:turn:${cleanTurnId || 'current'}:${eventId}`;
      const existing = this._sessionMap(cleanSessionId)?.get(taskId) || null;
      const cmd = toolEvent.cleanText(event.command || (event.input && event.input.command) || '', 200);
      return this._upsert(cleanSessionId, {
        taskId,
        agentSessionId,
        turnId: cleanTurnId,
        kind: existing?.kind || toolEvent.kindForTool(name),
        label: existing?.label || toolEvent.cleanText(name, 140),
        status: S.TS.toRegistryStatus(S.TS.nextStatus(existing?.status, event)),
        foregroundState: 'foreground',
        provider,
        model,
        toolName: existing?.toolName || name,
        summary: toolEvent.cleanText(`Awaiting approval${cmd ? ': ' + cmd : ` for ${name}`}`, 240),
        inputPreview: existing?.inputPreview || toolEvent.stableJsonPreview(event.input || '', 500),
        controlCaps: ['view', 'approve', 'deny'],
        workerScope,
        metadata: {
          eventId,
          permId: toolEvent.cleanText(event.permId || event.perm_id || '', 80),
          schemaVersion: Number(event.schemaVersion || event.schema_version || 1),
          intent: event.intent && typeof event.intent === 'object' ? { ...event.intent } : null,
          permissionContextId: toolEvent.cleanText(event.permissionContextId || event.permission_context_id || '', 2048),
          toolCallId: toolEvent.cleanText(event.toolCallId || event.tool_call_id || '', 2048),
          turnId: toolEvent.cleanText(event.turnId || event.turn_id || cleanTurnId || '', 2048),
          command: cmd,
          reason: toolEvent.cleanText(event.reason || '', 300),
          reasonCode: toolEvent.cleanText(event.reasonCode || event.reason_code || event.evaluated?.reasonCode || '', 80),
          approvalOptions: Array.isArray(event.approvalOptions)
            ? event.approvalOptions.filter((option) => typeof option === 'string').slice(0, 8)
            : [],
          state: toolEvent.cleanText(event.state || 'awaiting_user', 40),
          stateRevision: Math.max(1, Number(event.stateRevision || event.state_revision || 1) || 1),
          executionPhase: toolEvent.cleanText(event.executionPhase || event.execution_phase || 'awaiting_permission', 40),
          turnOpen: event.turnOpen !== false && event.turn_open !== false,
          activeExecution: event.activeExecution === true || event.active_execution === true,
          clock: event.clock && typeof event.clock === 'object' ? { ...event.clock } : null,
        },
      });
    }
    // Approval resolved: allow → back to running (the tool_running/tool_result
    // that follow keep it accurate); anything else → failed (denied/cancelled).
    if (type === 'permission_resolved') {
      const name = toolEvent.toolEventName(event);
      const eventId = toolEvent.toolEventId(event, name);
      const taskId = `${cleanSessionId}:turn:${cleanTurnId || 'current'}:${eventId}`;
      const existing = this._sessionMap(cleanSessionId)?.get(taskId) || null;
      const allowed = S.TS.isAllowDecision(event);
      return this._upsert(cleanSessionId, {
        taskId,
        agentSessionId,
        turnId: cleanTurnId,
        kind: existing?.kind || toolEvent.kindForTool(name),
        label: existing?.label || toolEvent.cleanText(name, 140),
        status: S.TS.toRegistryStatus(S.TS.nextStatus(existing?.status, event)),
        foregroundState: allowed ? 'foreground' : 'background',
        provider,
        model,
        toolName: existing?.toolName || name,
        summary: toolEvent.cleanText(allowed ? `Running ${existing?.toolName || name}` : `Denied ${existing?.toolName || name}`, 240),
        inputPreview: existing?.inputPreview || '',
        controlCaps: ['view'],
        workerScope,
        metadata: { eventId },
      });
    }
    if (type === 'tool_result' || type === 'tool_done') {
      const explicitName = event.tool || event.name || event.toolName || event.tool_name || '';
      const name = explicitName ? toolEvent.toolEventName(event) : '';
      const eventId = toolEvent.toolEventId(event, name);
      const taskId = `${cleanSessionId}:turn:${cleanTurnId || 'current'}:${eventId}`;
      const existing = this._sessionMap(cleanSessionId)?.get(taskId) || null;
      const resolvedName = name || existing?.toolName || 'tool';
      const failed = S.TS.isFailureResult(event);
      return this._upsert(cleanSessionId, {
        taskId,
        agentSessionId,
        turnId: cleanTurnId,
        kind: existing?.kind || toolEvent.kindForTool(resolvedName),
        label: existing?.label || toolEvent.cleanText(event.summary || resolvedName, 140) || resolvedName,
        status: S.TS.toRegistryStatus(S.TS.nextStatus(existing?.status, event)),
        foregroundState: 'background',
        provider,
        model,
        toolName: resolvedName,
        summary: toolEvent.cleanText(event.summary || (failed ? `Failed ${resolvedName}` : `Completed ${resolvedName}`), 240),
        inputPreview: toolEvent.stableJsonPreview(event.input || event.args || '', 500),
        outputRef: toolEvent.cleanText(event.outputRef || event.output_ref || '', 500),
        controlCaps: ['view'],
        workerScope,
        metadata: {
          eventId,
          error: toolEvent.cleanText(event.error || '', 300),
        },
      });
    }
    if (type === 'skill_loaded' || type === 'skill_load_failed') {
      const name = toolEvent.cleanText(event.skill || event.name || 'skill', 80);
      const failed = type === 'skill_load_failed';
      const eventId = toolEvent.toolEventId(event, `skill-${name}`);
      return this._upsert(cleanSessionId, {
        taskId: `${cleanSessionId}:turn:${cleanTurnId || 'current'}:${eventId}`,
        agentSessionId,
        turnId: cleanTurnId,
        kind: 'skill',
        label: failed ? `Skill failed: ${name}` : `Skill loaded: ${name}`,
        status: failed ? 'failed' : 'completed',
        foregroundState: 'background',
        provider,
        model,
        toolName: 'skill_loaded',
        summary: toolEvent.cleanText(event.summary || (failed ? `Failed to load ${name}` : `Loaded ${name}`), 240),
        inputPreview: toolEvent.stableJsonPreview(event.input || event.args || { skill_name: name }, 500),
        controlCaps: ['view'],
        workerScope,
        metadata: { eventId, skill: name },
      });
    }
    if (type === 'cancelled') {
      return this.completeTurn({ sessionId: cleanSessionId, turnId: cleanTurnId, status: 'cancelled', summary: 'Cancelled' });
    }
    return null;
  }

  completeTurn({ sessionId, turnId = '', status = 'completed', summary = '' } = {}) {
    const cleanSessionId = String(sessionId || '').trim();
    const cleanTurnId = toolEvent.cleanText(turnId, 160);
    if (!cleanSessionId) return null;
    const map = this._sessionMap(cleanSessionId);
    if (!map) return null;
    const normalizedStatus = S.TERMINAL_STATUSES.has(status) ? status : 'completed';
    const now = this.now();
    let changed = null;
    for (const task of map.values()) {
      if (cleanTurnId && task.turnId !== cleanTurnId) continue;
      if (!S.ACTIVE_STATUSES.has(task.status)) continue;
      changed = this._upsert(cleanSessionId, {
        ...task,
        status: normalizedStatus,
        foregroundState: 'background',
        summary: toolEvent.cleanText(summary || task.summary || normalizedStatus, 240),
        updatedAt: now,
        completedAt: now,
      });
    }
    return changed;
  }

  // The boot sweep knows the durable transcript has already closed this turn,
  // but this registry may still be cold after restart. Retire matching DB rows
  // through the owner worker without calling listRuntimeTasks on the main loop.
  retireTurnWithoutHydration({ sessionId, turnId = '', status = 'stopped', summary = '' } = {}) {
    const cleanSessionId = String(sessionId || '').trim();
    const cleanTurnId = toolEvent.cleanText(turnId, 160);
    if (!cleanSessionId || !cleanTurnId) return { changed: null, persisted: null };
    const normalizedStatus = S.TERMINAL_STATUSES.has(status) ? status : 'stopped';
    const now = this.now();
    let changed = null;
    const map = this.sessions.get(cleanSessionId);
    if (map) {
      for (const task of map.values()) {
        if (task.turnId !== cleanTurnId || !S.ACTIVE_STATUSES.has(task.status)) continue;
        changed = this._upsert(cleanSessionId, {
          ...task,
          status: normalizedStatus,
          foregroundState: 'background',
          summary: toolEvent.cleanText(summary || task.summary || normalizedStatus, 240),
          updatedAt: now,
          completedAt: now,
        });
      }
    }
    const persisted = S.dispatchOwnerMutation(this.db, 'completeRuntimeTasksForTurn', [
      cleanSessionId,
      cleanTurnId,
      {
        status: normalizedStatus,
        summary: toolEvent.cleanText(summary || normalizedStatus, 240),
        updatedAt: now,
        completedAt: now,
      },
    ], 'runtime-work-retire-turn');
    return { changed, persisted };
  }

  requestStop(sessionId, { turnId = '' } = {}) {
    const cleanSessionId = String(sessionId || '').trim();
    const cleanTurnId = toolEvent.cleanText(turnId, 160);
    const map = this._sessionMap(cleanSessionId);
    if (!map) return null;
    let changed = null;
    for (const task of map.values()) {
      if (!S.ACTIVE_STATUSES.has(task.status)) continue;
      // Scope to the turn being cancelled when known — flipping every
      // active-status task also captures stale leftovers from prior turns,
      // which completeTurn (turn-scoped) then never clears.
      if (cleanTurnId && task.turnId !== cleanTurnId) continue;
      changed = this._upsert(cleanSessionId, {
        ...task,
        status: 'stopping',
        summary: 'Stopping',
        updatedAt: this.now(),
      });
    }
    return changed;
  }

  // A raw-active task whose status can no longer be trusted (no update within
  // its stale window) is demoted to a terminal 'stopped' so the snapshot's
  // recency filter can retire it, instead of keeping it pinned forever.
  _retireStaleActiveTasks(sessionId, map, now) {
    for (const task of map.values()) {
      if (!S.ACTIVE_STATUSES.has(task.status)) continue;
      if (task.status === 'awaiting_permission') continue;
      const updatedAt = Number(task.updatedAt || task.startedAt || 0) || 0;
      const staleAfterMs = task.status === 'stopping' ? S.STOPPING_STALE_MS : S.ACTIVE_TASK_STALE_MS;
      if (!updatedAt || (now - updatedAt) <= staleAfterMs) continue;
      this._upsert(sessionId, {
        ...task,
        status: 'stopped',
        foregroundState: 'background',
        updatedAt: now,
        completedAt: now,
        metadata: {
          ...(task.metadata || {}),
          staleActiveMarker: true,
          staleAfterMs,
        },
      });
    }
  }

  snapshot(sessionId, { queue = null, hydrate = true, now: projectionNow } = {}) {
    const cleanSessionId = String(sessionId || '').trim();
    const map = hydrate
      ? (this._sessionMap(cleanSessionId) || new Map())
      : (this.sessions.get(cleanSessionId) || new Map());
    const now = Number.isFinite(projectionNow) ? projectionNow : this.now();
    // Request-zone projections are read-only. buildRuntimeWorkSnapshot applies
    // the same stale-task public shape without hydrating or persisting changes.
    if (hydrate) this._retireStaleActiveTasks(cleanSessionId, map, now);
    const snapshot = toolEvent.buildRuntimeWorkSnapshot(cleanSessionId, Array.from(map.values()), { queue, now });
    const goal = this.goalProjections.get(cleanSessionId) || null;
    if (goal) snapshot.goal = goal;
    return snapshot;
  }

  summary(sessionId, options = {}) {
    const snapshot = this.snapshot(sessionId, options);
    return {
      running: snapshot.counts.running,
      shells: snapshot.counts.shells,
      agents: snapshot.counts.agents,
      tools: snapshot.counts.tools,
      skills: snapshot.counts.skills,
      queued: snapshot.counts.queued,
      updatedAt: snapshot.updatedAt,
    };
  }

  enqueueGoalContinuation(goalId, context = {}) {
    const cleanGoalId = String(goalId || '').trim();
    if (!cleanGoalId || this.goalContinuations.has(cleanGoalId)) return false;
    this.goalContinuations.set(cleanGoalId, {
      goalId: cleanGoalId,
      ...context,
    });
    return true;
  }

  takeGoalContinuations() {
    const pending = Array.from(this.goalContinuations.values());
    this.goalContinuations.clear();
    return pending;
  }

  takeGoalContinuation(goalId) {
    const key = String(goalId || '').trim();
    const pending = this.goalContinuations.get(key) || null;
    if (pending) this.goalContinuations.delete(key);
    return pending;
  }
};

S.__module.exports = {
  ACTIVE_STATUSES: S.ACTIVE_STATUSES,
  TERMINAL_STATUSES: S.TERMINAL_STATUSES,
  buildRuntimeWorkSnapshot: toolEvent.buildRuntimeWorkSnapshot,
  RuntimeWorkRegistry: S.RuntimeWorkRegistry,
  createRuntimeWorkRegistry: toolEvent.createRuntimeWorkRegistry,
  kindForTool: toolEvent.kindForTool,
};