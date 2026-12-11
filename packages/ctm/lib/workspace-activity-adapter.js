'use strict';
const path = require('node:path');
const { fileURLToPath } = require('node:url');

// ---------------------------------------------------------------------------
// The pure native-execution projector + host-local PathUri decoder.
//
// These functions are deliberately I/O-free. They read ONLY the provider metadata that
// proves a command actually ran in a host-local workspace: the typed executor cwd, the
// execution source/status and the item identity. Commands, prompts, aggregated output,
// environment and the raw provider payload never cross this boundary.
// ---------------------------------------------------------------------------

const MAX_EXECUTOR_PATH_URI = 8192;
// Native `CommandExecutionSource` allowlist for this repair. `agent` is the interactive
// runtime; `unified_exec_startup` is the startup/paginated executor whose records carry the
// authoritative nested cwd. Everything else (`unified_exec_interaction`, `user_shell`, an
// absent or unknown value) is NOT foreground execution evidence.
const EXECUTOR_SOURCES = new Set(['agent', 'unified_exec_startup']);

// A Windows drive-letter or UNC path decoded while running on a POSIX host names a filesystem
// namespace this process cannot observe.
function looksForeignPlatform(decoded, platform) {
  if (platform === 'win32') return !/^[A-Za-z]:[\\/]/.test(decoded) && !decoded.startsWith('\\\\');
  return /^\/[A-Za-z]:($|[\\/])/.test(decoded);
}

/**
 * Decode a native typed `PathUri` into a host-local absolute filesystem path.
 * Rejects: non-string/oversized/NUL values, non-`file:` schemes, remote hosts, query or
 * fragment components, relative decoded paths and foreign-platform path shapes.
 */
function decodeExecutorPathUri(value, { platform = process.platform } = {}) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_EXECUTOR_PATH_URI
    || value.includes('\0')) return { ok: false, reason: 'invalid_path_uri' };
  let url;
  try { url = new URL(value); } catch { return { ok: false, reason: 'invalid_path_uri' }; }
  if (url.protocol !== 'file:') return { ok: false, reason: 'invalid_path_uri' };
  // `file://evil/repo` decodes to `/repo` on POSIX — the host must be checked, never trusted
  // to fileURLToPath.
  if (url.hostname !== '' && url.hostname !== 'localhost') return { ok: false, reason: 'nonlocal_executor' };
  if (url.search || url.hash) return { ok: false, reason: 'invalid_path_uri' };
  let decoded;
  try { decoded = fileURLToPath(url); } catch { return { ok: false, reason: 'invalid_path_uri' }; }
  if (typeof decoded !== 'string' || decoded.length === 0 || decoded.length > MAX_EXECUTOR_PATH_URI
    || decoded.includes('\0')) return { ok: false, reason: 'invalid_path_uri' };
  if (platform === 'win32' ? !/^[A-Za-z]:[\\/]/.test(decoded) && !decoded.startsWith('\\\\') : !decoded.startsWith('/')) {
    return { ok: false, reason: 'invalid_path_uri' };
  }
  if (looksForeignPlatform(decoded, platform)) return { ok: false, reason: 'nonlocal_executor' };
  return { ok: true, path: decoded };
}

function isCommandExecutionItem(item) {
  if (!item || typeof item !== 'object') return false;
  // Exact native TurnItem variant names only. Never lowercase-and-guess an underscore
  // conversion from an arbitrary string — `CommandExecution` (paginated rollout) and
  // `command_execution` (legacy item.completed) are the two shapes this repair supports.
  return item.type === 'CommandExecution' || item.type === 'command_execution';
}

// Workspace evidence is only ever a COMPLETED item. The observed native paginated shape is
// `event_msg` -> `payload.type=item_completed` -> `payload.item`; the alternate JSON/AppServer
// shape carries the completed item at the top level. A `started`/`updated` wrapper is never
// accepted — a status of `completed` on a started wrapper is a contradictory record, not
// evidence that a process ran.
const COMPLETED_ITEM_WRAPPERS = new Set(['item_completed', 'item.completed']);

function nativeCommandExecutionItem(record) {
  if (!record || typeof record !== 'object') return null;
  const wrapper = typeof record.type === 'string' ? record.type : '';
  const payload = record.payload && typeof record.payload === 'object' ? record.payload : null;
  if (wrapper === 'event_msg' && payload && COMPLETED_ITEM_WRAPPERS.has(payload.type)) {
    const item = payload.item;
    return isCommandExecutionItem(item) ? { item, payload } : null;
  }
  if (COMPLETED_ITEM_WRAPPERS.has(wrapper)) {
    const item = record.item;
    return isCommandExecutionItem(item) ? { item, payload: null } : null;
  }
  return null;
}

function nativeThreadOf(record, payload) {
  const source = payload && typeof payload === 'object' ? payload : record;
  const value = source.thread_id ?? source.threadId ?? record.thread_id ?? record.threadId;
  return typeof value === 'string' && value ? value : '';
}

function nativeTurnOf(record, payload) {
  const source = payload && typeof payload === 'object' ? payload : record;
  const value = source.turn_id ?? source.turnId ?? record.turn_id ?? record.turnId;
  return typeof value === 'string' ? value : '';
}

// `new Date(ms).toISOString()` throws RangeError beyond ±8.64e15 ms, which is INSIDE the
// Number.isSafeInteger range — so a safe integer is not by itself a usable timestamp. A value
// outside the representable range is not provenance; it is refused as a bounded reason instead of
// crashing the stream mid-record.
const MAX_DATE_MS = 8.64e15;
function nativeTimeMs(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= MAX_DATE_MS) {
      return value;
    }
  }
  return null;
}

/** A record `timestamp` string is only provenance when it names a representable instant. */
function nativeTimestampString(value) {
  if (typeof value !== 'string' || !value) return '';
  return Number.isFinite(Date.parse(value)) ? value : '';
}

/**
 * Project one native Codex `CommandExecution` completion into the narrow workspace-activity
 * envelope. Returns `{ activity, provenance }` or `{ activity: null, reason }`.
 *
 * `providerSessionId` is the mapped provider thread for this record. The record's native
 * payload thread must match it — a record from an unrelated thread can never select this
 * tab's foreground workspace.
 */
function nativeCodexWorkspaceActivity(record, options = {}) {
  const { providerSessionId, actorId, actorRole, sourceId, sourceEpoch, byteStart, byteEnd } = options;
  // `byteStart` inclusive, `byteEnd` after the LF. A missing/negative/reversed cursor
  // cannot be used for completion-observed ordering.
  if (!Number.isSafeInteger(byteStart) || byteStart < 0
    || !Number.isSafeInteger(byteEnd) || byteEnd <= byteStart) {
    return { activity: null, reason: 'invalid_source_cursor' };
  }
  const found = nativeCommandExecutionItem(record);
  if (!found) return { activity: null, reason: 'unsupported_record' };
  const { item, payload } = found;
  const itemId = typeof item.id === 'string' && item.id ? item.id : '';
  if (!itemId) return { activity: null, reason: 'unsupported_record' };
  const status = typeof item.status === 'string' ? item.status : '';
  const source = typeof item.source === 'string' ? item.source : '';
  // Only an executed command is evidence. `completed` is the steady state; `failed` counts
  // only when an integer exit_code proves a process actually ran (declined / never-launched
  // failures have no exit status).
  if (status === 'completed') {
    if (!EXECUTOR_SOURCES.has(source)) return { activity: null, reason: 'not_executed' };
  } else if (status === 'failed') {
    if (!Number.isInteger(item.exit_code)) return { activity: null, reason: 'not_executed' };
    if (!EXECUTOR_SOURCES.has(source)) return { activity: null, reason: 'not_executed' };
  } else {
    return { activity: null, reason: 'not_executed' };
  }
  const decoded = decodeExecutorPathUri(item.cwd);
  if (!decoded.ok) return { activity: null, reason: decoded.reason };
  const nativeThreadId = nativeThreadOf(record, payload);
  if (!nativeThreadId) return { activity: null, reason: 'unsupported_record' };
  if (typeof providerSessionId !== 'string' || !providerSessionId
    || nativeThreadId !== providerSessionId) {
    return { activity: null, reason: 'provider_thread_mismatch' };
  }
  const startedAtMs = nativeTimeMs(payload?.started_at_ms, record.started_at_ms);
  const completedAtMs = nativeTimeMs(payload?.completed_at_ms, record.completed_at_ms);
  const observedAt = completedAtMs != null
    ? new Date(completedAtMs).toISOString()
    : nativeTimestampString(record.timestamp);
  // No representable observation time means the record cannot be ordered or aged at all. The
  // reason stays inside the declared union (no new code): the record is simply not projectable.
  if (!observedAt) return { activity: null, reason: 'unsupported_record' };
  return {
    activity: {
      eventId: `codex:${providerSessionId}:${itemId}:execution-completed`,
      actorId, actorRole, sourceId, sourceEpoch, sourceSeq: byteStart,
      path: decoded.path, evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
      phase: 'execution-completed', observedAt,
    },
    // `startedAtMs` is provenance only — never an ordering sequence.
    provenance: {
      byteStart, byteEnd, nativeThreadId, nativeTurnId: nativeTurnOf(record, payload),
      startedAtMs, completedAtMs,
    },
  };
}

// Normalize only provider metadata that proves a tool actually ran.  Commands,
// prompts and output deliberately never cross this boundary.
function nonEmpty(value) { return typeof value === 'string' && value.trim() ? value.trim() : ''; }
function location(value) { return typeof value === 'string' && value.length <= 8192 && !value.includes('\0') && path.isAbsolute(value) ? value : ''; }
function pathFromInput(input) {
  if (!input || typeof input !== 'object') return '';
  // Typed resource paths identify the effective destination and outrank the
  // hook's inherited launch cwd.
  return location(input.file_path || input.filePath || input.path || input.workdir || input.new_cwd || input.cwd);
}
function normalizeWorkspaceActivity(provider, route, payload = {}) {
  const event = String(route || '').toLowerCase();
  const actual = event === 'posttooluse' || event === 'posttoolusefailure' || event === 'tool-execution-completed' || event === 'cwdchanged';
  if (!actual) return null;
  const hasToolInput = payload.tool_input && (typeof payload.tool_input === 'object' || typeof payload.tool_input === 'string');
  let input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : payload;
  if (typeof payload.tool_input === 'string') {
    try { input = JSON.parse(payload.tool_input); } catch { return null; }
  }
  const effectivePath = event === 'cwdchanged' ? location(payload.new_cwd) : hasToolInput ? pathFromInput(input) : '';
  const toolId = nonEmpty(payload.tool_use_id || payload.toolId || payload.id || (event === 'cwdchanged' && payload.event_id));
  const sourceId = nonEmpty(payload.thread_id || payload['thread-id'] || payload.session_id || payload.sessionId);
  if (!effectivePath || (!toolId && event !== 'cwdchanged') || !sourceId) return null;
  const phase = event === 'cwdchanged' ? 'context-changed' : 'execution-completed';
  return {
    eventId: toolId ? `${provider}:${sourceId}:${toolId}:${phase}` : '',
    actorId: nonEmpty(payload.agent_id || payload.actor_id || payload.actorId) || `${provider}:${sourceId}`,
    actorRole: payload.agent_id ? 'subagent' : ['worker', 'subagent', 'background'].includes(payload.actor_role || payload.actorRole) ? (payload.actor_role || payload.actorRole) : 'foreground', sourceId,
    sourceEpoch: nonEmpty(payload.source_epoch || payload.sourceEpoch) || 'default',
    sourceSeq: Number.isSafeInteger(payload.execution_start_seq) ? payload.execution_start_seq : null,
    path: effectivePath, evidenceKind: input.file_path || input.filePath ? 'tool-file-path' : 'executor-cwd',
    orderingKind: event === 'cwdchanged' ? 'arrival-observed' : Number.isSafeInteger(payload.execution_start_seq) ? 'source-start' : 'completion-observed', phase,
  };
}
module.exports = {
  decodeExecutorPathUri,
  nativeCodexWorkspaceActivity,
  // The record's own native thread id. The read-lane projector has no mapped provider session
  // yet, so it projects with this value and the CONSUMER re-applies the same mapped-thread
  // guard (never a second protocol interpreter).
  nativeRecordThreadId: (record) => nativeThreadOf(record, null) || nativeThreadOf(record, record && record.payload),
  normalizeWorkspaceActivity,
};
