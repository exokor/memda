// @a4-section memda-ctm-history/part-01 -- moved verbatim from ../memda-ctm-history.js (V lines 15-1105) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let TS, _cloneJson, crypto, isPartRecordType, messageTimeMs, redactSecrets, transcriptSource;
srv.$mirrors({
  TS: (v) => { TS = v; }, _cloneJson: (v) => { _cloneJson = v; }, crypto: (v) => { crypto = v; },
  isPartRecordType: (v) => { isPartRecordType = v; }, messageTimeMs: (v) => { messageTimeMs = v; },
  redactSecrets: (v) => { redactSecrets = v; }, transcriptSource: (v) => { transcriptSource = v; },
});
// @a4-prelude-end

const PENDING_PERMISSION_TAIL_BYTES = 1024 * 1024;
const MEMDA_DELTA_CHECKPOINT_VERSION = 1;
const MEMDA_DELTA_RECENT_MESSAGES = 64;
const MEMDA_DELTA_PARENT_LINKS = 4096;
// db-owner OOM fix — a heap snapshot of a crash-loop showed the
// resumable checkpoint dominated by many copies of a pathological multi-MB
// message .content, e.g. a runtime-diagnostic reason that embedded a whole
// file/tool payload). Bounds the TEXT retained per message in the checkpoint's
// `recentMessages` — generous default so ordinary messages are never touched.
let checkpointTextCapEnabled, checkpointTextCapBytes, _capCheckpointMessage, _capPendingFoldEntries; srv.$step(() => { ({
  checkpointTextCapEnabled,
  checkpointTextCapBytes,
  capCheckpointMessage: _capCheckpointMessage,
  // Bounds `fold.pendingToolCalls` / `pendingTurnSegments` /
  // `pendingProviderAttempts` entries the same way `_capCheckpointMessage` bounds
  // `recentMessages` — see the extended comment on `capPendingFoldEntry`.
  capPendingFoldEntries: _capPendingFoldEntries,
} = require('./memda-checkpoint-caps')); }, 'const');
// Leave headroom below memda-history-cutover-v2's hard 1 MiB durable envelope.
// Individual text caps are insufficient because ancestry and ordinary retained
// messages add up across fields.
const MEMDA_CHECKPOINT_TARGET_BYTES = 896 * 1024;
let MEMDA_PROVIDER_ATTEMPT_SUPERSEDE; srv.$step(() => { (MEMDA_PROVIDER_ATTEMPT_SUPERSEDE = process.env.MEMDA_PROVIDER_ATTEMPT_SUPERSEDE !== '0'); }, 'const');
// checkpoint_too_large livelock —
// a session can wedge repeatedly at the same byte offset because `ctx.pendingAssistantText` (the
// open-turn streamed-text accumulator) has NO upper bound while a turn stays open, unlike every
// OTHER fold field (recentMessages/parentLinks/projectionSourceOrdinals are capped by
// `_compactMemdaCheckpoint`; pendingTurnSegments caps per-segment via TURN_SEGMENT_TEXT_CAP with
// coalescing). A turn that streams thousands of small text deltas without a closing terminal
// event accumulates pendingAssistantText linearly with no ceiling, and a >1MiB checkpoint on one
// chunk reproduces byte-for-byte on retry (same window, same accumulation) — deterministic
// livelock, not merely a large single line.
//
// Fix by construction: once pendingAssistantText crosses this spill threshold mid-turn, flush it
// into a durable partial-assistant row NOW (the existing `boundary: 'step'` continuation path —
// same mechanism already used when messageId changes) instead of letting it keep growing in the
// checkpoint. The turn stays open (tool calls / narration segments / thinking flag are preserved,
// only the pending TEXT is spilled), so behavior for a legitimately huge streamed response is
// unchanged except that it is now represented as several bounded rows instead of one unbounded
// checkpoint string — no content is dropped, it is committed instead of held pending.
let MEMDA_IMPORT_LIVENESS_ENABLED; srv.$step(() => { (MEMDA_IMPORT_LIVENESS_ENABLED = process.env.CTM_MEMDA_IMPORT_LIVENESS !== '0'); }, 'const');
const PENDING_ASSISTANT_TEXT_SPILL_BYTES = 128 * 1024;

function memdaNarrationRowsEnabled() {
  return process.env.CTM_MEMDA_NARRATION_ROWS !== '0';
}

function memdaNarrationSingleSourceEnabled() {
  return memdaNarrationRowsEnabled() && process.env.CTM_MEMDA_NARRATION_SINGLE_SOURCE !== '0';
}

function memdaEventTimeFidelityEnabled() {
  return process.env.CTM_MEMDA_EVENT_TIME_FIDELITY !== '0';
}

// buildMemdaLlmContextMessages() seeds context for a NEW turn — the
// live prompt is appended separately by the caller (e.g.
// packages/agent/conversation/turn-context.js's normalizeContextList, which pushes
// the current prompt AFTER its contextMessages seed). So every assistant text
// projectTurns() emits here is, by construction, a PRIOR run's final answer:
// tag it so a compaction-laundered or replayed claim from an earlier run
// reads as "not re-verified this turn" instead of indistinguishable from this
// turn's own freshly-derived narration.
const PRIOR_ANSWER_HEADER = '[prior-turn answer — claims below were not re-verified this turn]\n';

function memdaContextProvenanceEnabled() {
  return process.env.MEMDA_CONTEXT_PROVENANCE !== '0';
}

// Idempotent: a text already starting with the header (re-projection of an
// already-tagged prior turn, e.g. through a compaction reset base) is left
// alone rather than double-prefixed.
function withPriorAnswerHeader(text) {
  if (!memdaContextProvenanceEnabled()) return text;
  if (typeof text !== 'string' || !text) return text;
  if (text.startsWith(PRIOR_ANSWER_HEADER)) return text;
  return `${PRIOR_ANSWER_HEADER}${text}`;
}

function cloneToolCalls(toolCalls) {
  return JSON.parse(JSON.stringify(toolCalls || []));
}

// Rows persisted while the bare+named double-recording bug was live carry one
// generic {name:'tool', status:'working'} entry plus the real named entry per
// id. Collapse each id to its richest entry; entries without ids pass through.
function dedupeToolCallsById(toolCalls) {
  const list = Array.isArray(toolCalls) ? toolCalls : [];
  const byId = new Map();
  const out = [];
  for (const call of list) {
    const id = call && call.id;
    if (!id) {
      out.push(call);
      continue;
    }
    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, call);
      out.push(call);
      continue;
    }
    const existingGeneric = !existing.name || existing.name === 'tool';
    const candidateGeneric = !call.name || call.name === 'tool';
    if (existingGeneric && !candidateGeneric) {
      out[out.indexOf(existing)] = call;
      byId.set(id, call);
    }
    // Otherwise keep the first (already-rich) entry and drop the duplicate.
  }
  return out;
}

const RAW_DSML_MARKER = '(?:[|\\uFF5C]\\s*){1,2}DSML\\s*(?:[|\\uFF5C]\\s*){1,2}';
let RAW_DSML_TOOL_CALLS_RE; srv.$step(() => { (RAW_DSML_TOOL_CALLS_RE = new RegExp('<\\s*' + RAW_DSML_MARKER + '\\s*tool_calls\\s*>[\\s\\S]*?<\\/\\s*' + RAW_DSML_MARKER + '\\s*tool_calls\\s*>', 'gi')); }, 'const');
let RAW_DSML_INVOKE_RE; srv.$step(() => { (RAW_DSML_INVOKE_RE = new RegExp('<\\s*' + RAW_DSML_MARKER + '\\s*invoke\\b[^>]*>[\\s\\S]*?<\\/\\s*' + RAW_DSML_MARKER + '\\s*invoke\\s*>', 'gi')); }, 'const');
let RAW_DSML_OPEN_TAG_RE; srv.$step(() => { (RAW_DSML_OPEN_TAG_RE = new RegExp('<\\s*' + RAW_DSML_MARKER + '\\s*(?:tool_calls|invoke|parameter)\\b', 'gi')); }, 'const');
let RAW_DSML_CLOSE_TAG_RE; srv.$step(() => { (RAW_DSML_CLOSE_TAG_RE = new RegExp('<\\/\\s*' + RAW_DSML_MARKER + '\\s*(?:tool_calls|invoke|parameter)\\s*>', 'gi')); }, 'const');

function countMatches(text, regex) {
  regex.lastIndex = 0;
  let count = 0;
  while (regex.exec(text)) count += 1;
  regex.lastIndex = 0;
  return count;
}

function isMarkdownFenceLine(line) {
  return /^\s{0,3}(```+|~~~+)/.test(line);
}

function isMarkdownThematicBreakLine(line) {
  return /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line);
}

function normalizeMemdaDisplayContent(text) {
  if (!text) return '';
  const withoutClosedControlBlocks = String(text)
    .replace(RAW_DSML_TOOL_CALLS_RE, '')
    .replace(RAW_DSML_INVOKE_RE, '');

  const out = [];
  let dsmlDepth = 0;
  let inFence = false;

  for (const line of withoutClosedControlBlocks.split('\n')) {
    const opens = countMatches(line, RAW_DSML_OPEN_TAG_RE);
    const closes = countMatches(line, RAW_DSML_CLOSE_TAG_RE);
    if (dsmlDepth > 0 || opens || closes) {
      dsmlDepth = Math.max(0, dsmlDepth + opens - closes);
      continue;
    }

    if (isMarkdownFenceLine(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }

    if (!inFence && isMarkdownThematicBreakLine(line)) continue;
    out.push(line);
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function comparableAssistantContent(text) {
  return normalizeMemdaDisplayContent(text)
    .toLowerCase()
    .replace(/[`*_#>\[\](){}"']/g, ' ')
    .replace(/[-–—:;,.!?|/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function looseAssistantContentMatch(a, b) {
  const left = comparableAssistantContent(a);
  const right = comparableAssistantContent(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const shorter = left.length <= right.length ? left : right;
  const longer = left.length <= right.length ? right : left;
  if (shorter.length < 160) return false;
  const probe = shorter.slice(0, Math.min(shorter.length, 900));
  return longer.includes(probe);
}

function unwrapCodingNoChangeWrapper(text) {
  const content = String(text || '').trim();
  if (!content) return null;
  if (!/\bI did not make code changes, so I am not marking this coding task complete\./i.test(content)) return null;
  if (!/\bBlocked reason:\s*(?:coding_task_finished_without_changes|edit_tool_produced_no_diff)\b/i.test(content)) return null;
  const marker = /\nLast agent output:\n/i.exec(content);
  if (!marker) return '';
  return normalizeMemdaDisplayContent(content.slice(marker.index + marker[0].length));
}

function immediateAssistantDuplicateIndex(messages, content, timestamp) {
  const candidateMs = messageTimeMs({ timestamp });
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || message.role === 'user') return -1;
    if (message.role !== 'assistant') continue;
    const existingMs = messageTimeMs(message);
    if (candidateMs && existingMs && Math.abs(candidateMs - existingMs) > 2 * 60 * 1000) return -1;
    return looseAssistantContentMatch(message.content, content) ? i : -1;
  }
  return -1;
}

// id/name extraction comes from the canonical tool-state machine so this
// projection and the WORK-bar registry agree on identity (and on '' = no name).
function toolEventId(event) {
  return TS.toolEventId(event);
}

function toolEventName(event) {
  return TS.toolEventName(event) || 'tool';
}

// A still-open tool card is one that hasn't reached a terminal status — i.e. it's
// 'working' (running) or 'awaiting_permission'. Used to bind a result/permission
// event to the right card when no id is present.
function isOpenToolCall(tc) {
  return tc && (tc.status === 'working' || tc.status === 'awaiting_permission');
}

function findToolCallForResult(toolCalls, event) {
  const id = toolEventId(event);
  if (id) {
    for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
      if (toolCalls[i].id === id) return i;
    }
  }

  const name = toolEventName(event);
  for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
    if (isOpenToolCall(toolCalls[i]) && toolCalls[i].name === name) return i;
  }

  for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
    if (isOpenToolCall(toolCalls[i])) return i;
  }

  return toolCalls.length - 1;
}

// Translates `cli_fallback_tool` (codex.js) into
// the flat tool_call/tool_result shape below already understands. Called
// ONCE by turn.js's emitMemdaProgress, feeding the live WORK-bar, the
// runtime work registry, AND the live broadcast (an earlier pass wired only the
// WORK-bar side). Redacted here (not just server.js's durable branch)
// since this event now reaches the rendered UI, not an unread frame.
function cliFallbackToolToFlatEvent(event) {
  const toolCall = event.toolCall && typeof event.toolCall === 'object' ? event.toolCall : {};
  const id = String(toolCall.toolCallId || toolCall.id || '');
  const name = String(toolCall.name || 'tool');
  if (toolCall.status !== 'completed' && toolCall.status !== 'failed') {
    return { type: 'tool_call', id, name, input: toolCall.input || null, summary: `Running ${name}` };
  }
  const failed = toolCall.status === 'failed';
  const rawOutput = toolCall.result && typeof toolCall.result === 'object' ? String(toolCall.result.output || '') : '';
  const output = redactSecrets(rawOutput);
  return { type: 'tool_result', id, name, output, error: failed ? (output || 'failed') : null, summary: `${failed ? 'Failed' : 'Completed'} ${name}` };
}

function applyMemdaToolEvent(toolCalls, event) {
  if (!event || typeof event !== 'object') return toolCalls;
  const eventTimestamp = event.timestamp || event.startedAt || event.started_at || '';
  const eventCompletedAt = event.completedAt || event.completed_at || event.finishedAt || event.finished_at || eventTimestamp;
  const eventDuration = Number(event.duration_ms != null ? event.duration_ms : event.durationMs);
  if (event.type === 'skill_loaded' || event.type === 'skill_load_failed') {
    const skillName = event.skill || event.skill_name || event.input?.skill_name || event.args?.skill_name || 'skill';
    const input = event.input || event.args || {
      skill_name: skillName,
      source: event.source || '',
      prefix: event.prefix || '',
      agent_type: event.agentType || event.agent_type || '',
    };
    const skillCall = {
      name: 'skill_loaded',
      summary: event.summary || (event.type === 'skill_load_failed' ? `Failed to load skill: ${skillName}` : `Loaded skill: ${skillName}`),
      args: input,
      status: event.type === 'skill_load_failed' ? 'error' : 'done',
      output: event.error || '',
    };
    if (eventTimestamp) skillCall.startedAt = eventTimestamp;
    if (eventCompletedAt) skillCall.completedAt = eventCompletedAt;
    if (Number.isFinite(eventDuration) && eventDuration >= 0) skillCall.duration_ms = eventDuration;
    toolCalls.push(skillCall);
    return toolCalls;
  }
  if (event.type === 'tool_call') {
    const id = toolEventId(event);
    const name = toolEventName(event);
    if (id) {
      // Streaming providers emit an early bare tool_call (id only, no
      // name/args) when the tool_use block opens, then the full named call
      // when it executes. Merge by id so the bare one never survives as a
      // phantom generic "tool" entry.
      for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
        const existing = toolCalls[i];
        if (existing.id !== id) continue;
        if (name !== 'tool') existing.name = name;
        if (event.summary) existing.summary = event.summary;
        const args = event.args || event.input || null;
        if (args) existing.args = args;
        if (!existing.startedAt && eventTimestamp) existing.startedAt = eventTimestamp;
        return toolCalls;
      }
    }
    const toolCall = {
      name,
      summary: event.summary || '',
      args: event.args || event.input || null,
      status: TS.toLegacyToolStatus(TS.nextStatus('', event)),
      output: '',
    };
    if (eventTimestamp) toolCall.startedAt = eventTimestamp;
    if (id) toolCall.id = id;
    toolCalls.push(toolCall);
    return toolCalls;
  }
  // A tool blocked on the user's approval — flip its card to awaiting_permission
  // (matched by toolCallId) so a reloaded transcript shows it distinctly, not as a
  // generic "working" spinner. Mirrors the WORK-bar registry via the same machine.
  if (event.type === 'permission_request') {
    if (!toolCalls.length) return toolCalls;
    const idx = findToolCallForResult(toolCalls, event);
    const tc = toolCalls[idx];
    if (tc) {
      tc.status = TS.toLegacyToolStatus(TS.nextStatus(tc.status, event));
      tc.permId = event.permId || event.perm_id || tc.permId || '';
      tc.command = event.command || (event.input && event.input.command) || tc.command || '';
      tc.reason = event.reason || tc.reason || '';
    }
    return toolCalls;
  }
  if (event.type === 'permission_resolved') {
    if (!toolCalls.length) return toolCalls;
    const idx = findToolCallForResult(toolCalls, event);
    const tc = toolCalls[idx];
    if (tc) tc.status = TS.toLegacyToolStatus(TS.nextStatus(tc.status, event));
    return toolCalls;
  }
  if (event.type === 'tool_result' || event.type === 'tool_done') {
    if (!toolCalls.length) return toolCalls;
    const idx = findToolCallForResult(toolCalls, event);
    const tc = toolCalls[idx];
    tc.status = TS.toLegacyToolStatus(TS.nextStatus(tc.status, event));
    tc.summary = event.summary || tc.summary || '';
    tc.output = event.output || event.result || '';
    if (!tc.startedAt && event.startedAt) tc.startedAt = event.startedAt;
    if (eventCompletedAt) tc.completedAt = eventCompletedAt;
    if (Number.isFinite(eventDuration) && eventDuration >= 0) {
      tc.duration_ms = eventDuration;
    } else if (tc.startedAt && tc.completedAt) {
      const start = Date.parse(tc.startedAt);
      const end = Date.parse(tc.completedAt);
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) tc.duration_ms = end - start;
    }
  }
  return toolCalls;
}

function extractText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && block.text)
      .map((block) => block.text)
      .join('\n');
  }
  if (typeof content.text === 'string') return content.text;
  return '';
}

function messageText(entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (entry.message && entry.message.content !== undefined) return extractText(entry.message.content);
  if (entry.content !== undefined) return extractText(entry.content);
  return '';
}

function normalizeToolEvent(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.type === 'tool_call' || entry.type === 'tool_result' || entry.type === 'tool_done' || entry.type === 'skill_loaded' || entry.type === 'skill_load_failed') {
    return entry;
  }
  if (!isPartRecordType(entry.type)) return null;
  const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
  if (entry.partType === 'skill_loaded' || entry.partType === 'skill_load_failed') {
    return {
      type: entry.partType,
      skill: data.skill || data.skill_name || data.input?.skill_name || data.args?.skill_name || '',
      summary: data.summary || '',
      input: data.input || data.args || null,
      args: data.args || data.input || null,
      source: data.source || '',
      prefix: data.prefix || '',
      agentType: data.agentType || data.agent_type || '',
      error: data.error || '',
      timestamp: data.timestamp || entry.timestamp || '',
      startedAt: data.startedAt || data.started_at || entry.timestamp || '',
      completedAt: data.completedAt || data.completed_at || data.finishedAt || data.finished_at || entry.timestamp || '',
      duration_ms: data.duration_ms != null ? data.duration_ms : data.durationMs,
    };
  }
  if (entry.partType !== 'tool_call' && entry.partType !== 'tool_result' && entry.partType !== 'tool_done') return null;
  // A fully-empty mirrored tool part (no id, name, input, or summary) is writer
  // junk — the progress mirror used to record the stream-processor's re-emitted
  // events whose fields live under event.data, producing one empty tool_call twin
  // per narration/thinking part. Rendering it would add a phantom generic "tool"
  // row per turn. (The mirror is fixed to read event.data; this guard cleans up
  // transcripts written before the fix.)
  if (entry.partType === 'tool_call'
      && !(data.id || data.tool_call_id || data.toolCallId)
      && !(data.name || data.tool)
      && !data.summary
      && data.input == null && data.args == null) {
    return null;
  }
  return {
    type: entry.partType,
    id: data.id || data.tool_call_id || data.toolCallId || '',
    tool_call_id: data.tool_call_id || data.id || data.toolCallId || '',
    tool: data.tool || data.name || 'tool',
    name: data.name || data.tool || 'tool',
    summary: data.summary || '',
    args: data.args || data.input || null,
    input: data.input || data.args || null,
    output: data.output || data.result || '',
    result: data.result || data.output || '',
    error: data.error || null,
    timestamp: data.timestamp || entry.timestamp || '',
    startedAt: data.startedAt || data.started_at || (entry.partType === 'tool_call' ? entry.timestamp || '' : ''),
    completedAt: data.completedAt || data.completed_at || data.finishedAt || data.finished_at
      || (entry.partType === 'tool_result' || entry.partType === 'tool_done' ? entry.timestamp || '' : ''),
    duration_ms: data.duration_ms != null ? data.duration_ms : data.durationMs,
  };
}

function normalizeRuntimeEventData(entry) {
  if (!entry || typeof entry !== 'object' || !isPartRecordType(entry.type) || entry.partType !== 'runtime_event') return null;
  const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
  const payload = data.data && typeof data.data === 'object' ? data.data : {};
  const eventType = String(data.type || data.name || '').trim();
  if (!eventType) return null;
  return {
    eventType,
    eventId: String(data.eventId || data.event_id || ''),
    status: String(data.status || data.state || ''),
    timestamp: entry.timestamp || data.timestamp || '',
    // Threaded by runtime-events.js's RuntimeEventWriter._appendTranscript
    // (top-level on the persisted record, sibling to `data`/nested payload).
    // Needed to correlate a run-level `task_failed` event with the attempt/
    // finalize failure parts from the SAME turn (keyed dedupe).
    turnId: String(data.turnId || data.turn_id || ''),
    payload,
  };
}

// One failure, one row. Independent fallback hash for parts that predate
// the `dedupeKey` field (or never carried one, e.g. an older transcript being
// replayed). Must match packages/agent/coding/stream-processor.js's `_failureDedupeKey`
// byte-for-byte: sha256(turnId + '\0' + message), first 24 hex chars.
function _memdaFailureDedupeKey(turnId, message) {
  return crypto.createHash('sha256')
    .update(String(turnId || ''))
    .update('\0')
    .update(String(message || ''))
    .digest('hex')
    .slice(0, 24);
}

// A failed turn's classified error (signatureCode + remediation, no raw
// JSON in userMessage) is the truthful, actionable copy. Prefer it whole —
// truncating a provider error can cut the ONLY actionable sentence (e.g. "...
// must have data retention enabled"). Only fall back to a truncated raw reason
// when no classified copy exists at all.
function runtimeEventReasonText(payload = {}) {
  const providerError = payload.providerError && typeof payload.providerError === 'object' ? payload.providerError : null;
  const classified = providerError?.userMessage ? String(providerError.userMessage).trim() : '';
  if (classified) {
    const remediationLabel = providerError?.remediation?.label ? String(providerError.remediation.label).trim() : '';
    return remediationLabel ? `${classified} ${remediationLabel}` : classified;
  }
  const raw = String(payload.reason || payload.error || payload.result?.error || payload.message || '').trim();
  return raw.length > 200 ? `${raw.slice(0, 200)}…` : raw;
}

function runtimeEventSeverity(eventType, payload = {}, status = '') {
  if (eventType === 'permission_denied' || eventType === 'task_failed' || eventType === 'tool_failed' || eventType === 'hook_failed') return 'error';
  if (eventType === 'diagnostic_recorded') {
    const level = String(payload.level || payload.severity || status || '').toLowerCase();
    if (level === 'error' || level === 'fatal') return 'error';
    return 'warn';
  }
  if (/failed|denied|blocked/.test(eventType)) return 'warn';
  return 'info';
}

// A `task_failed` runtime event fires from TWO unrelated emitters that share
// one event type: coding/task-tool.js:207 for a genuine subagent (always
// carries taskId/agentId), and stream-processor.js's event-spine projection
// of the WHOLE RUN failing (coding/event-spine.js maps it to SESSION_FAILED —
// no subagent involved). Only the former may say "Child task failed".
function _memdaRuntimeEventIsSubagentTask(payload = {}) {
  return Boolean(payload.taskId || payload.task_id || payload.agentId || payload.agent_id);
}

function runtimeEventSummary(eventType, payload = {}) {
  const tool = String(payload.tool || payload.name || '').trim();
  const reason = runtimeEventReasonText(payload);
  if (eventType === 'permission_requested') return `Permission requested${tool ? ` for ${tool}` : ''}.`;
  if (eventType === 'permission_resolved') {
    const decision = String(payload.decision || 'allowed').trim();
    return `Permission ${decision}${tool ? ` for ${tool}` : ''}.`;
  }
  if (eventType === 'permission_denied') return `Permission denied${tool ? ` for ${tool}` : ''}${reason ? `: ${reason}` : ''}.`;
  if (eventType === 'task_started') return `Child task started${payload.agent ? ` (${payload.agent})` : ''}.`;
  if (eventType === 'task_updated') return `Child task ${payload.state || payload.status || 'updated'}.`;
  if (eventType === 'task_finished') return `Child task finished${payload.status ? `: ${payload.status}` : ''}.`;
  if (eventType === 'task_failed') {
    return _memdaRuntimeEventIsSubagentTask(payload)
      ? `Child task failed${reason ? `: ${reason}` : ''}.`
      : `Run failed${reason ? `: ${reason}` : ''}.`;
  }
  if (eventType === 'tool_failed') {
    const remediation = payload.code === 'MEMDA_SHELL_UNLISTED_DENIED'
      ? ` ${payload.askReason || 'The command is not in the built-in allowlist.'} Open the Pending tab to allow it once or add a scoped rule for ${payload.command_head || 'the command'}.`
      : '';
    return `Tool failed${tool ? `: ${tool}` : ''}${reason ? ` — ${reason}` : ''}.${remediation}`;
  }
  if (eventType === 'tool_blocked') return `Tool blocked${tool ? `: ${tool}` : ''}${reason ? ` — ${reason}` : ''}.`;
  if (eventType === 'hook_failed') return `Hook failed${reason ? `: ${reason}` : ''}.`;
  if (eventType === 'diagnostic_recorded') return reason || String(payload.summary || 'Runtime diagnostic recorded.');
  if (eventType === 'prompt_built') {
    const stable = Number(payload.stableSectionCount || 0);
    const dynamic = Number(payload.dynamicSectionCount || 0);
    const tokens = Number(payload.tokenEstimate || 0);
    return `Prompt built: ${stable} stable, ${dynamic} dynamic${tokens ? `, ~${tokens} tokens` : ''}.`;
  }
  return eventType.replace(/_/g, ' ');
}

function runtimeMessageFromEvent(entry, ctx) {
  const event = normalizeRuntimeEventData(entry);
  if (!event) return null;
  const severity = runtimeEventSeverity(event.eventType, event.payload, event.status);
  if (severity === 'info') return null;
  const summary = runtimeEventSummary(event.eventType, event.payload);
  if (!summary) return null;
  const fallbackIdentity = crypto.createHash('sha256')
    .update(String(event.eventType || 'runtime'))
    .update('\0')
    .update(summary)
    .update('\0')
    .update(String(entry?.seq ?? entry?.sequence ?? entry?.source_seq ?? ''))
    .update('\0')
    .update(String(ctx?.lastEventTimestamp || ''))
    .digest('hex')
    .slice(0, 24);
  // A run-level `task_failed` (no subagent) reports the SAME failure
  // the attempt-evidence and finalize terminal parts persist. Key it the same
  // way so the caller can collapse it with whichever of those parts shows up,
  // in either order.
  const isRunLevelFailure = event.eventType === 'task_failed' && !_memdaRuntimeEventIsSubagentTask(event.payload);
  const failureDedupeKey = isRunLevelFailure
    ? (String(event.payload.dedupeKey || '')
      || _memdaFailureDedupeKey(event.turnId, String(event.payload.error || event.payload.message || event.payload.reason || '')))
    : '';
  return {
    role: 'system',
    content: `Memda runtime: ${summary}`,
    timestamp: event.timestamp || entry?.timestamp
      || (memdaEventTimeFidelityEnabled()
        ? (ctx?.openTurnActivityTimestamp || ctx?.lastEventTimestamp || 0)
        : (process.env.MEMDA_HISTORY_REPAIR !== '0'
          ? (ctx?.openTurnActivityTimestamp || new Date().toISOString())
          : 0)),
    uuid: entry && entry.uuid
      ? entry.uuid
      : `memda-runtime-${event.eventId || event.timestamp || fallbackIdentity}`,
    parentUuid: entry && entry.parentUuid != null
      ? entry.parentUuid
      : (process.env.MEMDA_HISTORY_REPAIR !== '0' ? (ctx?.openTurnPromptUuid || undefined) : undefined),
    runtimeDiagnostic: {
      severity,
      eventType: event.eventType,
      eventId: event.eventId,
      permissionContextId: event.payload.permissionContextId || '',
      taskId: event.payload.taskId || '',
      tool: event.payload.tool || event.payload.name || '',
    },
    metadata: failureDedupeKey ? { failureDedupeKey } : undefined,
  };
}

function compactMemdaToolCallSummary(call = {}) {
  const name = String(call.name || call.tool || 'tool').trim() || 'tool';
  const status = String(call.status || '').trim();
  const summary = String(call.summary || call.result_summary || '').trim();
  const pieces = [name];
  if (status) pieces.push(status);
  const head = pieces.join(' ');
  return summary ? `${head}: ${summary}` : head;
}

// --- Ordered turn segments -----------------------------------------------
// The memda jsonl interleaves assistant narration (`partType:'text'`), model
// reasoning (`partType:'reasoning'` — zai/deepseek/moonshot surface it), and tool
// events inside one turn. The fold used to keep only the tool calls (narration
// accumulated into pendingAssistantText and was then DISCARDED when the terminal
// assistant record folded — the "turn-by-turn text is missing" bug). Segments
// preserve the order so the activity panel can replay the
// turn as narration → tools → narration, and they ride on the activity message's
// metadata (metadata is persisted whole by db._messageRowMeta, so they survive
// the durable row store).
const TURN_SEGMENT_TEXT_CAP = 20000; // chars per narration/reasoning segment
const TURN_SEGMENT_MAX = 400;        // segments per turn (defensive)

function _capSegmentText(text) {
  const s = String(text || '');
  return s.length > TURN_SEGMENT_TEXT_CAP ? `${s.slice(0, TURN_SEGMENT_TEXT_CAP)}\n…[truncated]` : s;
}

function _pushTurnSegment(ctx, segment) {
  if (!ctx.pendingTurnSegments) {
    ctx.pendingTurnSegments = [];
    ctx.pendingTurnSegmentsDropped = 0;
    ctx.pendingTurnSegmentsDroppedChars = 0;
  }
  const list = ctx.pendingTurnSegments;
  // Coalesce split deltas only inside one producer-defined semantic section.
  // Message identity alone is insufficient: one assistant message may contain
  // multiple reasoning blocks with different visibility (including redaction).
  const last = list[list.length - 1];
  if (last && segment.text != null && last.kind === segment.kind
      && last.messageId && segment.messageId && last.messageId === segment.messageId
      && String(last.sectionId || '') === String(segment.sectionId || '')
      && String(last.visibility || 'unknown') === String(segment.visibility || 'unknown')) {
    const incoming = String(segment.text || '');
    const room = Math.max(0, TURN_SEGMENT_TEXT_CAP - String(last.text || '').replace(/\n…\[truncated\]$/, '').length);
    if (incoming.length > room) ctx.pendingTurnSegmentsDroppedChars += incoming.length - room;
    if (room > 0) last.text = _capSegmentText(String(last.text || '').replace(/\n…\[truncated\]$/, '') + incoming);
    return;
  }
  if (list.length >= TURN_SEGMENT_MAX) {
    ctx.pendingTurnSegmentsDropped += 1;
    ctx.pendingTurnSegmentsDroppedChars += String(segment.text || '').length;
    return;
  }
  if (segment.text != null) {
    const raw = String(segment.text);
    if (raw.length > TURN_SEGMENT_TEXT_CAP) ctx.pendingTurnSegmentsDroppedChars += raw.length - TURN_SEGMENT_TEXT_CAP;
    segment.text = _capSegmentText(raw);
  }
  list.push(segment);
}

// Consume the open turn's segments for attachment to its activity message.
// Text segments hold RAW part text while pending (coalescing deltas must keep
// interior whitespace — trimming per-delta glued words together); display
// normalization happens once here. `options.excludeNarration` is used by the
// no-final flush path, where the concatenated narration becomes the assistant
// bubble itself — repeating it in the activity panel would double-render it.
function _takeTurnSegments(ctx, options = {}) {
  const list = ctx.pendingTurnSegments || [];
  const dropped = ctx.pendingTurnSegmentsDropped || 0;
  const droppedChars = ctx.pendingTurnSegmentsDroppedChars || 0;
  ctx.pendingTurnSegments = [];
  ctx.pendingTurnSegmentsDropped = 0;
  ctx.pendingTurnSegmentsDroppedChars = 0;
  const segments = [];
  for (const segment of list) {
    if (options.excludeNarration && segment.kind === 'narration') continue;
    if (segment.text != null) {
      const text = normalizeMemdaDisplayContent(segment.text);
      const stateOnlyReasoning = (segment.kind === 'reasoning' || segment.kind === 'reasoning_state')
        && ['redacted', 'omitted'].includes(String(segment.visibility || ''));
      if (!text && !stateOnlyReasoning) {
        if (segment.kind === 'reasoning_state') segments.push({ ...segment, text: '' });
        continue;
      }
      segments.push({ ...segment, text });
    } else {
      segments.push(segment);
    }
  }
  // The trailing tool-free narration IS often the final answer itself
  // (finalOutput accrues tool-free turn text) — the answer card already shows
  // it, so replaying it at the bottom of the activity panel would render the
  // same prose twice back-to-back.
  const finalText = typeof options.dropTrailingNarrationWithin === 'string'
    ? options.dropTrailingNarrationWithin
    : '';
  if (finalText && !options.excludeNarration) {
    if (!memdaNarrationRowsEnabled()) {
      for (let index = segments.length - 1; index >= 0; index--) {
        if (segments[index].kind === 'narration' && finalText.includes(segments[index].text)) {
          segments.splice(index, 1);
        }
      }
    } else {
      while (segments.length) {
        const last = segments[segments.length - 1];
        if (last.kind !== 'narration' || !finalText.includes(last.text)) break;
        segments.pop();
      }
    }
  }
  if (!segments.length) return null;
  return { segments, dropped, droppedChars };
}

function _resetTurnSegments(ctx) {
  ctx.pendingTurnSegments = [];
  ctx.pendingTurnSegmentsDropped = 0;
  ctx.pendingTurnSegmentsDroppedChars = 0;
}

function _segmentsHaveReasoning(taken) {
  return !!(taken && taken.segments.some((s) => s.kind === 'reasoning'));
}

function _attachTurnSegments(message, taken) {
  if (!message || !taken) return message;
  message.metadata = Object.assign({}, message.metadata, { turnSegments: taken.segments });
  if (taken.dropped > 0) message.metadata.turnSegmentsDropped = taken.dropped;
  if (taken.droppedChars > 0) message.metadata.turnSegmentsDroppedChars = taken.droppedChars;
  return message;
}

function turnActivityCalls(toolCalls = [], sawThinking = false, completed = false) {
  const calls = Array.isArray(toolCalls) ? cloneToolCalls(toolCalls).filter(Boolean) : [];
  if (sawThinking && !calls.some((call) => call && (call.name === 'think' || call.tool === 'think'))) {
    calls.unshift({
      name: 'think',
      tool: 'think',
      summary: completed ? 'Reasoning step completed' : 'Memda is thinking',
      status: completed ? 'done' : 'working',
      output: '',
    });
  }
  if (completed) {
    for (const call of calls) {
      if (call && (!call.status || call.status === 'working')) call.status = 'done';
    }
  }
  return calls;
}

function openTurnActivityMessage(toolCalls = [], sawThinking = false, timestamp = '', segments = null, providerAttempts = [], promptUuid = '') {
  // Real reasoning segments make the synthetic "think" row redundant noise.
  const calls = turnActivityCalls(toolCalls, sawThinking && !_segmentsHaveReasoning(segments), false);
  const attempts = Array.isArray(providerAttempts) ? _cloneJson(providerAttempts, []) : [];
  // Narration-only segments never create a panel by themselves: with no tools
  // to interleave they add nothing beyond the (partial/final) answer prose.
  if (!sawThinking && calls.length === 0 && !_segmentsHaveReasoning(segments) && attempts.length === 0) return null;
  const lines = ['Memda is working on this prompt.'];
  const visibleCalls = calls.slice(-6);
  if (visibleCalls.length) {
    for (const call of visibleCalls) lines.push(`- ${compactMemdaToolCallSummary(call)}`);
    if (calls.length > visibleCalls.length) lines.push(`- +${calls.length - visibleCalls.length} earlier activities`);
  } else if (sawThinking) {
    lines.push('- Memda is thinking');
  }
  return _attachTurnSegments({
    role: 'system',
    content: lines.join('\n'),
    timestamp,
    // Stamp a uuid on this synthesized live-activity row (it has no backing jsonl
    // record) so EVERY displayed message carries a uuid. Without it, the client's
    // all-or-nothing uuid gate used to disable the branch pager for the whole session
    // whenever an open turn was present. It threads to its linear predecessor on the
    // client through the owning prompt, and is replaced on the next durable reload.
    uuid: `memda-open-turn-${promptUuid || timestamp || 'live'}`,
    parentUuid: promptUuid || undefined,
    toolCalls: calls.length
      ? cloneToolCalls(calls)
      : [{ name: 'think', tool: 'think', summary: 'Memda is thinking', status: 'working' }],
    liveActivity: true,
    agentLabel: 'Memda',
    metadata: { source: 'memda-open-turn-activity', providerAttempts: attempts.length ? attempts : undefined },
  }, segments);
}

function completedTurnActivityMessage(toolCalls = [], sawThinking = false, timestamp = '', key = '', segments = null, ownerMessageUuid = '', providerAttempts = []) {
  const calls = turnActivityCalls(toolCalls, sawThinking && !_segmentsHaveReasoning(segments), true);
  const attempts = Array.isArray(providerAttempts) ? _cloneJson(providerAttempts, []) : [];
  if (!sawThinking && calls.length === 0 && !_segmentsHaveReasoning(segments) && attempts.length === 0) return null;
  const lines = ['Memda activity log for this prompt.'];
  const visibleCalls = calls.slice(-8);
  if (visibleCalls.length) {
    for (const call of visibleCalls) lines.push(`- ${compactMemdaToolCallSummary(call)}`);
    if (calls.length > visibleCalls.length) lines.push(`- +${calls.length - visibleCalls.length} earlier activities`);
  }
  return _attachTurnSegments({
    role: 'system',
    content: lines.join('\n'),
    timestamp,
    uuid: `memda-completed-turn-${key || timestamp || 'activity'}`,
    toolCalls: calls,
    liveActivity: true,
    agentLabel: 'Memda',
    metadata: {
      source: 'memda-completed-turn-activity',
      completed: true,
      ownerMessageUuid: ownerMessageUuid || undefined,
      providerAttempts: attempts.length ? attempts : undefined,
    },
  }, segments);
}

// `terminal`, when present, is the normalized turn_terminal record
// carried through as metadata.terminal alongside the legacy two-bucket summary
// (stopReason/activitySummary) so old sessions with no turn_terminal part still
// render exactly as before (additive, not a replacement).
function stoppedTurnActivityMessage(toolCalls = [], sawThinking = false, timestamp = '', key = '', reason = 'cancelled', segments = null, ownerMessageUuid = '', terminal = null, providerAttempts = []) {
  const calls = turnActivityCalls(toolCalls, sawThinking && !_segmentsHaveReasoning(segments), false);
  const attempts = Array.isArray(providerAttempts) ? _cloneJson(providerAttempts, []) : [];
  // A turn that died before producing ANY output (provider failed pre-stream,
  // watchdog/boot-sweep close) still must leave a visible terminal card — the
  // zero-evidence early-return only applies to legacy stops with no terminal
  // record (every non-completed terminal state renders).
  if (!sawThinking && calls.length === 0 && !_segmentsHaveReasoning(segments) && !terminal && attempts.length === 0) return null;
  const stopReason = reason === 'error' || reason === 'runtime_error' || reason === 'aborted' ? 'error' : 'cancelled';
  const summary = stopReason === 'error'
    ? 'Stopped after an error before a final response.'
    : 'Stopped before a final response.';
  for (const call of calls) {
    if (!call) continue;
    if (!call.status || call.status === 'working' || call.status === 'awaiting_permission') {
      call.status = stopReason === 'error' ? 'error' : 'stopped';
      call.result_summary = call.result_summary || summary;
    }
  }
  const lines = ['Memda activity log for this prompt.'];
  const visibleCalls = calls.slice(-8);
  if (visibleCalls.length) {
    for (const call of visibleCalls) lines.push(`- ${compactMemdaToolCallSummary(call)}`);
    if (calls.length > visibleCalls.length) lines.push(`- +${calls.length - visibleCalls.length} earlier activities`);
  }
  return _attachTurnSegments({
    role: 'system',
    content: lines.join('\n'),
    timestamp,
    uuid: `memda-stopped-turn-${key || timestamp || 'activity'}`,
    toolCalls: calls,
    liveActivity: true,
    agentLabel: 'Memda',
    metadata: {
      source: 'memda-stopped-turn-activity',
      completed: true,
      stopped: true,
      stopReason,
      activitySummary: summary,
      ownerMessageUuid: ownerMessageUuid || undefined,
      terminal: terminal || undefined,
      providerAttempts: attempts.length ? attempts : undefined,
    },
  }, segments);
}

function terminalBoundaryMessageFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const type = String(entry.type || '').trim();
  const partType = String(entry.partType || '').trim();
  const boundaryType = isPartRecordType(type) ? partType : type;
  if (boundaryType === 'cancelled') return null;
  if (boundaryType !== 'error' && boundaryType !== 'runtime_error' && boundaryType !== 'aborted') {
    return null;
  }

  const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
  const rawMessage = data.message || data.error || entry.message || entry.error || '';
  const fallback = boundaryType === 'aborted'
    ? 'Memda aborted before producing a response.'
    : 'Memda failed before producing a response.';
  const message = String(rawMessage || fallback).trim();
  const prefix = boundaryType === 'aborted' ? '[Memda aborted]' : '[Memda error]';

  return {
    role: 'system',
    content: `${prefix} ${message}`.trim(),
    timestamp: entry.timestamp || data.timestamp || 0,
    uuid: entry.uuid || undefined,
    parentUuid: entry.parentUuid != null ? entry.parentUuid : undefined,
    runtimeDiagnostic: {
      severity: 'error',
      eventType: boundaryType,
      providerError: data.providerError || null,
    },
  };
}

function memdaTextPartContent(entry) {
  if (!entry || typeof entry !== 'object' || !isPartRecordType(entry.type) || entry.partType !== 'text') return '';
  const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
  return normalizeMemdaDisplayContent(data.text || data.content || entry.text || '');
}

function summarizePromptManifest(data = {}, timestamp = '') {
  if (!data || typeof data !== 'object') return null;
  return {
    promptManifestId: data.promptManifestId || '',
    stableHash: data.stableHash || '',
    dynamicHash: data.dynamicHash || '',
    stableSectionCount: Number(data.stableSectionCount || 0),
    dynamicSectionCount: Number(data.dynamicSectionCount || 0),
    tokenEstimate: Number(data.tokenEstimate || 0),
    cacheBoundaryAfter: data.cacheBoundaryAfter || '',
    sections: Array.isArray(data.sections)
      ? data.sections.map((section) => ({
        id: section.id || '',
        kind: section.kind || '',
        source: section.source || '',
        cacheable: section.cacheable !== false,
        tokenEstimate: Number(section.tokenEstimate || 0),
      }))
      : [],
    timestamp,
  };
}

function extractMemdaRuntimeDiagnostics(filePath, options = {}) {
  let raw = '';
  try { raw = transcriptSource.readTranscriptBufferSync(filePath).toString('utf8'); } catch { return { promptManifest: null, events: [], eventCount: 0, errorCount: 0 }; }
  const limit = Number.isFinite(Number(options.limit)) ? Math.max(0, Number(options.limit)) : 200;
  const events = [];
  let promptManifest = null;
  let eventCount = 0;
  let errorCount = 0;

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!isPartRecordType(entry.type)) continue;
    if (entry.partType === 'prompt_manifest') {
      promptManifest = summarizePromptManifest(entry.data, entry.timestamp || '');
      continue;
    }
    const event = normalizeRuntimeEventData(entry);
    if (!event) continue;
    eventCount += 1;
    const severity = runtimeEventSeverity(event.eventType, event.payload, event.status);
    if (severity === 'error') errorCount += 1;
    events.push({
      eventType: event.eventType,
      eventId: event.eventId,
      severity,
      summary: runtimeEventSummary(event.eventType, event.payload),
      status: event.status,
      timestamp: event.timestamp,
      permissionContextId: event.payload.permissionContextId || '',
      tool: event.payload.tool || event.payload.name || '',
      taskId: event.payload.taskId || '',
      agent: event.payload.agent || '',
      source: event.payload.source || '',
    });
  }

  return {
    promptManifest,
    events: limit > 0 ? events.slice(-limit) : events,
    eventCount,
    errorCount,
  };
}

function isTerminalToolBoundary(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.type === 'cancelled' || entry.type === 'error' || entry.type === 'runtime_error' || entry.type === 'aborted') return true;
  if (!isPartRecordType(entry.type)) return false;
  return entry.partType === 'cancelled'
    || entry.partType === 'error'
    || entry.partType === 'runtime_error'
    || entry.partType === 'aborted';
}

// --- whole-file parse memoization -------------------------------------------
// readMemdaCtmHistory does a readFileSync + per-line JSON.parse + projection of
// the ENTIRE transcript — ~0.5s warm (multi-second cold off network storage) for
// a ~100MB session, yielding a ~20MB message array. Under blob retirement
// row-store retirement the compatibility cache may be empty, so the Memda
// history serve AND every message send fell through to this parse
// on the main event loop on EVERY request — saturating the loop after a restart
// (the "Rehydrating Memda session history" spinner that never resolved for large
// sessions). Memoize by (path, size, mtime): a new turn changes size/mtime and
// invalidates naturally. Only large files are cached (small ones re-parse in a
// few ms and don't warrant the retained memory). Budgeted LRU, file-size as the
// (conservative, over-counting) memory proxy.
let MEMDA_HISTORY_CACHE_MIN_BYTES; srv.$step(() => { (MEMDA_HISTORY_CACHE_MIN_BYTES = Number(process.env.CTM_MEMDA_HISTORY_CACHE_MIN_BYTES) || 4 * 1024 * 1024); }, 'const');
let MEMDA_HISTORY_CACHE_BUDGET_BYTES; srv.$step(() => { (MEMDA_HISTORY_CACHE_BUDGET_BYTES = Number(process.env.CTM_MEMDA_HISTORY_CACHE_BUDGET_BYTES) || require('@memda/shared/memory-profile').getMemoryProfile().sizes.ctmMemdaHistoryCacheBytes); }, 'const'); // The profile default (small 64 MiB / standard 512 MiB). Env wins. Inline require: this file is at its file-size freeze (no net lines).
const _memdaHistoryCache = new Map(); // filePath -> { size, mtimeMs, history, bytes }
let _memdaHistoryCacheBytes = 0;

function _memdaHistoryCacheStore(filePath, entry) {
  const prev = _memdaHistoryCache.get(filePath);
  if (prev) _memdaHistoryCacheBytes -= prev.bytes || 0;
  _memdaHistoryCache.set(filePath, entry);
  _memdaHistoryCacheBytes += entry.bytes || 0;
  while (_memdaHistoryCacheBytes > MEMDA_HISTORY_CACHE_BUDGET_BYTES && _memdaHistoryCache.size > 1) {
    const oldestKey = _memdaHistoryCache.keys().next().value; // Map preserves insertion order → oldest first
    const oldest = _memdaHistoryCache.get(oldestKey);
    _memdaHistoryCache.delete(oldestKey);
    _memdaHistoryCacheBytes -= (oldest && oldest.bytes) || 0;
  }
}

// Test/diagnostic hook: drop all memoized parses.
function _clearMemdaHistoryCache() {
  _memdaHistoryCache.clear();
  _memdaHistoryCacheBytes = 0;
}

// --- Incremental parse (near-realtime import) ------------------------
// readMemdaCtmHistory is a pure FOLD over jsonl lines (state below) followed by
// EOF-only finishing passes (eof text flush, trailing coding-summary stamp, open-turn
// activity, global merge, display-parent attach). Folding [prefix] then [delta] is
// identical to folding [prefix+delta] in one pass — so the fold state persists per
// file (inside the history-cache entry) and a grown transcript re-parses ONLY its new
// bytes; the finishing passes re-run per call on a COPY so the resumable state is
// never contaminated by EOF-dependent output. Retroactive fold effects (error-retry
// pops, permission_resolved mutating an earlier card) happen INSIDE the fold and thus
// persist correctly by construction.
function _newMemdaParseState() {
  return {
    consumedBytes: 0,
    partialTail: Buffer.alloc(0), // raw bytes after the last newline (byte-level: torn UTF-8 safe)
    guard: '',                    // hash of the file's last ≤256 bytes at consumedBytes (rewrite detector)
    messages: [],
    pendingToolCalls: [],
    openTurnSawThinking: false,
    openTurnActivityTimestamp: '',
    lastEventTimestamp: '',
    openTurnHasUser: false,
    openTurnPromptUuid: '',
    pendingAssistantText: '',
    pendingAssistantTimestamp: '',
    pendingAssistantMessageId: '',
    // A coding_summary part is written just BEFORE the turn's final assistant entry
    // (the event fires right before `done`), so buffer it and stamp it onto that
    // assistant message when it's pushed. Also attached to the last assistant at EOF
    // for the rare case the part trails the assistant entry.
    pendingCodingSummary: null,
    // Durable approval cards: a permission_request part becomes a card message; a
    // later permission_resolved part marks that same card resolved (so a reload
    // shows an answered request as resolved, and a still-pending one as actionable).
    permissionCards: new Map(),
    // The latest durable model-context reset and the records appended after it.
    // Track this during the normal fold so display history and model context are
    // derived from one parse of the transcript, even for very large sessions.
    latestEmbeddedCompaction: null,
    embeddedCompactionAfterUuids: new Set(),
    // uuid -> parentUuid for EVERY jsonl record (incl. tool_call/tool_result parts that are
    // not rendered as messages). Used to resolve each displayed message's displayParentUuid
    // (the nearest displayed ancestor) so the client branch tree has exact edges.
    parentByUuid: Object.create(null),
    pendingAssistantUuid: '',
    pendingAssistantParent: null,
    syntheticActivityOrdinal: 0,
    // Source ordinals for rows synthesized only by _memdaFinishHistory. These
    // rows are not stored in state.messages, so their ordering identity must
    // travel separately across incremental-import checkpoints.
    projectionSourceOrdinals: Object.create(null),
    // Ordered narration / reasoning / tool segments for the OPEN turn (see the
    // "Ordered turn segments" block above). Consumed onto the turn's activity
    // message, reset at every turn boundary alongside pendingToolCalls.
    pendingTurnSegments: [],
    pendingTurnSegmentsDropped: 0,
    pendingTurnSegmentsDroppedChars: 0,
    completedActivityOwners: new Set(),
    pendingProviderAttempts: [],
    compactionRowsByOperationId: new Map(),
    // Keyed failure dedupe: (turnId, message-hash) -> index into
    // ctx.messages of the row currently representing that failure. Transient
    // (not part of the resumable delta-checkpoint — see _memdaCheckpointFold):
    // the checkpoint only carries a bounded tail of recent messages whose
    // indices are re-based on restore, so a stored index could point at the
    // wrong row after a resume. Worst case on a checkpoint-boundary split is
    // no dedupe for that one edge (unchanged from before this fix); the
    // common case — all three failure parts landing within one fold pass —
    // is unaffected.
    memdaFailureIndexByKey: new Map(),
  };
}
// @a4-epilogue-begin
srv.$provide({
  get PENDING_PERMISSION_TAIL_BYTES() { return PENDING_PERMISSION_TAIL_BYTES; },
  get MEMDA_DELTA_CHECKPOINT_VERSION() { return MEMDA_DELTA_CHECKPOINT_VERSION; },
  get MEMDA_DELTA_RECENT_MESSAGES() { return MEMDA_DELTA_RECENT_MESSAGES; },
  get MEMDA_DELTA_PARENT_LINKS() { return MEMDA_DELTA_PARENT_LINKS; },
  get checkpointTextCapEnabled() { return checkpointTextCapEnabled; },
  get checkpointTextCapBytes() { return checkpointTextCapBytes; },
  get _capCheckpointMessage() { return _capCheckpointMessage; },
  get _capPendingFoldEntries() { return _capPendingFoldEntries; },
  get MEMDA_CHECKPOINT_TARGET_BYTES() { return MEMDA_CHECKPOINT_TARGET_BYTES; },
  get MEMDA_PROVIDER_ATTEMPT_SUPERSEDE() { return MEMDA_PROVIDER_ATTEMPT_SUPERSEDE; },
  get MEMDA_IMPORT_LIVENESS_ENABLED() { return MEMDA_IMPORT_LIVENESS_ENABLED; },
  get PENDING_ASSISTANT_TEXT_SPILL_BYTES() { return PENDING_ASSISTANT_TEXT_SPILL_BYTES; },
  get memdaNarrationRowsEnabled() { return memdaNarrationRowsEnabled; },
  get memdaNarrationSingleSourceEnabled() { return memdaNarrationSingleSourceEnabled; },
  get PRIOR_ANSWER_HEADER() { return PRIOR_ANSWER_HEADER; },
  get withPriorAnswerHeader() { return withPriorAnswerHeader; },
  get cloneToolCalls() { return cloneToolCalls; }, get dedupeToolCallsById() { return dedupeToolCallsById; },
  get normalizeMemdaDisplayContent() { return normalizeMemdaDisplayContent; },
  get unwrapCodingNoChangeWrapper() { return unwrapCodingNoChangeWrapper; },
  get immediateAssistantDuplicateIndex() { return immediateAssistantDuplicateIndex; },
  get cliFallbackToolToFlatEvent() { return cliFallbackToolToFlatEvent; },
  get applyMemdaToolEvent() { return applyMemdaToolEvent; }, get extractText() { return extractText; },
  get messageText() { return messageText; }, get normalizeToolEvent() { return normalizeToolEvent; },
  get _memdaFailureDedupeKey() { return _memdaFailureDedupeKey; },
  get runtimeMessageFromEvent() { return runtimeMessageFromEvent; },
  get _pushTurnSegment() { return _pushTurnSegment; }, get _takeTurnSegments() { return _takeTurnSegments; },
  get _resetTurnSegments() { return _resetTurnSegments; },
  get openTurnActivityMessage() { return openTurnActivityMessage; },
  get completedTurnActivityMessage() { return completedTurnActivityMessage; },
  get stoppedTurnActivityMessage() { return stoppedTurnActivityMessage; },
  get terminalBoundaryMessageFromEntry() { return terminalBoundaryMessageFromEntry; },
  get memdaTextPartContent() { return memdaTextPartContent; },
  get extractMemdaRuntimeDiagnostics() { return extractMemdaRuntimeDiagnostics; },
  get isTerminalToolBoundary() { return isTerminalToolBoundary; },
  get MEMDA_HISTORY_CACHE_MIN_BYTES() { return MEMDA_HISTORY_CACHE_MIN_BYTES; },
  get _memdaHistoryCache() { return _memdaHistoryCache; },
  get _memdaHistoryCacheStore() { return _memdaHistoryCacheStore; },
  get _clearMemdaHistoryCache() { return _clearMemdaHistoryCache; },
  get _newMemdaParseState() { return _newMemdaParseState; },
}, 'ccccccccccccffcfffffffffffffffffffffffccfff');
}; // @a4-epilogue-end
