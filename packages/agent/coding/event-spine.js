'use strict';

const { EventEmitter } = require('node:events');
const { RuntimeEventWriter, createRuntimeEvent } = require('./runtime-events');
const { Confidence, EventName, Provenance, createLaneEvent } = require('./lane-events');

const DEFAULT_SEEN_LIMIT = 2000;

class EventSpine extends EventEmitter {
  constructor({ runtimeEvents = null, transcript = null, events = null, now = () => new Date().toISOString(), defaults = {}, seenLimit = DEFAULT_SEEN_LIMIT } = {}) {
    super();
    this.events = events || new EventEmitter();
    this.runtimeEvents = runtimeEvents || new RuntimeEventWriter({ transcript, events: this.events, now, defaults });
    this.now = now;
    this.defaults = defaults;
    this.seen = new Set();
    this.seenLimit = Math.max(100, Number(seenLimit) || DEFAULT_SEEN_LIMIT);
  }

  emitEvent(input, payload = {}, defaults = {}) {
    const raw = typeof input === 'string'
      ? { type: input, payload }
      : { ...(input || {}) };
    const event = this._normalize(raw, defaults);
    const key = dedupeKey(event);
    if (this.seen.has(key)) return event;
    this.seen.add(key);
    if (this.seen.size > this.seenLimit) {
      const first = this.seen.values().next().value;
      if (first) this.seen.delete(first);
    }
    this.runtimeEvents.emit(event, defaults);
    super.emit('event', event);
    super.emit(event.type, event);
    this.events?.emit?.('spine.event', event);
    this.events?.emit?.(`spine.${event.type}`, event);
    return event;
  }

  child(defaults = {}) {
    return new EventSpine({
      runtimeEvents: this.runtimeEvents.child(defaults),
      events: this.events,
      now: this.now,
      defaults: { ...this.defaults, ...defaults },
      seenLimit: this.seenLimit,
    });
  }

  _normalize(input = {}, defaults = {}) {
    return createRuntimeEvent({
      ...input,
      data: input.payload ?? input.data ?? {},
    }, {
      ...this.defaults,
      ...defaults,
      timestamp: input.timestamp || defaults.timestamp || this.now(),
    });
  }
}

function dedupeKey(event = {}) {
  const payload = event.payload || event.data || {};
  return [
    event.type || '',
    payload.callId || payload.toolCallId || payload.tool_call_id || payload.messageId || payload.message_id || '',
    payload.seq || payload.sequence || '',
    event.hash || '',
  ].join('\0');
}

function laneProjection(spine, { transcript = null, events = null, now = () => new Date().toISOString() } = {}) {
  const handler = (event) => {
    const payload = event.payload || event.data || {};
    const name = laneNameForRuntimeEvent(event.type);
    if (!name) return;
    const laneEvent = createLaneEvent({
      name,
      sessionId: event.sessionId,
      cwd: event.cwd,
      provider: event.provider,
      model: event.model,
      runId: event.turnId || event.id,
      provenance: Provenance.LIVE,
      confidence: Confidence.HIGH,
      timestamp: event.timestamp || now(),
      reason: payload.reason || payload.error || '',
      data: payload,
    });
    transcript?.appendLaneEvent?.(laneEvent);
    events?.emit?.('lane_event', laneEvent);
  };
  spine.on('event', handler);
  return () => spine.off('event', handler);
}

function progressProjection(spine, emitProgress) {
  if (typeof emitProgress !== 'function') return () => {};
  const handler = (event) => {
    const payload = event.payload || event.data || {};
    emitProgress({
      type: event.type,
      phase: payload.phase || phaseForRuntimeEvent(event.type),
      step: payload.step ?? -1,
      message: payload.message || progressMessageForEvent(event.type, payload),
      detail: { ...payload, runtimeEventId: event.id },
    });
  };
  spine.on('event', handler);
  return () => spine.off('event', handler);
}

function hookForwarder(spine, registry) {
  if (!registry?.run) return () => {};
  const handler = (event) => {
    registry.run('event', { event }).catch((/* expected: HookRegistry.run already catches
      every handler it invokes and emits hook_failed for it, so a rejection here can only
      come from its own bookkeeping; this forwarder is a fire-and-forget observer of the
      spine and its caller is spine.emit, which must not fail because a listener did. */) => {});
  };
  spine.on('event', handler);
  return () => spine.off('event', handler);
}

function laneNameForRuntimeEvent(type) {
  switch (type) {
    case 'session_started': return EventName.SESSION_RUNNING;
    case 'session_finished': return EventName.SESSION_FINISHED;
    case 'tool_started': return EventName.TOOL_STARTED;
    case 'tool_finished': return EventName.TOOL_FINISHED;
    case 'tool_failed': return EventName.TOOL_FAILED;
    case 'tool_blocked': return EventName.TOOL_FAILED;
    case 'permission_requested': return EventName.SESSION_WAITING;
    case 'permission_resolved': return EventName.SESSION_RUNNING;
    case 'task_started': return EventName.SESSION_RUNNING;
    case 'task_finished': return EventName.SESSION_FINISHED;
    case 'task_failed': return EventName.SESSION_FAILED;
    default: return null;
  }
}

function phaseForRuntimeEvent(type) {
  if (String(type).startsWith('tool_')) return 'tool';
  if (String(type).startsWith('permission_')) return 'permission';
  if (String(type).startsWith('task_')) return 'task';
  if (String(type).startsWith('compaction_')) return 'compaction';
  return 'runtime';
}

function progressMessageForEvent(type, payload = {}) {
  if (payload.message) return payload.message;
  if (type === 'tool_started') return `Running ${payload.name || payload.tool || 'tool'}`;
  if (type === 'tool_finished') return `Completed ${payload.name || payload.tool || 'tool'}`;
  if (type === 'tool_failed') return `Failed ${payload.name || payload.tool || 'tool'}`;
  if (type === 'permission_requested') return 'Waiting for approval';
  return type;
}

module.exports = {
  EventSpine,
  dedupeKey,
  laneProjection,
  progressProjection,
  hookForwarder,
};
