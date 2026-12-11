'use strict';

// Descriptor-only reader for the unindexed Codex rollout lane. Small records
// use typed projection; oversized records use bounded streaming field decoding.
// Logical byte blocks stay addressable after their display pages are evicted.

const fs = require('node:fs');
const { codexMessageFromEntry, codexStructuredMessageFromEntry } = require('./session-history');
const { projectCodexSpan, firstRecordHeader, UNREADABLE_CODES } = require('./raw-codex-semantic-projection');
const { normalizeVisibleToolOutput } = require('./codex-visible-tool-output');
const { fileChangeModels } = require('./codex-file-change');
const { historyPromptText } = require('./history-prompt-marks');
const { renderCodexHistoryAnsi, _internal: { sgr, pickStyleTable, blankRows, normalizeCellOutput, execScript } } = require('./codex-history-terminal-renderer');

// Lazy so a require cycle in session-history (large) can't break worker boot (same shape as session-prompt-index).
let _isCodexSyntheticUserText = null;
function codexSynthetic(text) {
  if (!_isCodexSyntheticUserText) {
    try { _isCodexSyntheticUserText = require('./session-history').isCodexSyntheticUserText; }
    catch { _isCodexSyntheticUserText = () => false; }
  }
  return _isCodexSyntheticUserText(text);
}

// The prompt text for a unit that is a real (human) user prompt, else undefined. `promptText` rides on the unit
// beside its (possibly rendered) text so the history window can mark the unit's first row without re-reading it.
function promptTextOf(unit) {
  if (unit.role !== 'user' || unit.metadata?.kind === 'tool_result') return undefined;
  const text = String(unit.text || '');
  if (codexSynthetic(text)) return undefined;
  return historyPromptText(text) ?? undefined;
}

const UTF8_CONTINUATION = 0x80;
const UTF8_CONTINUATION_MASK = 0xc0;
const MAX_UTF8_BACKTRACK = 3;
const MAX_BLOCK_BYTES = 32_768;

function asSafeNonNegativeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative safe integer`);
  return value;
}

function readAt(fd, position, length, fileOps) {
  if (!length) return Buffer.alloc(0);
  const buffer = Buffer.alloc(length);
  const bytesRead = fileOps.readSync(fd, buffer, 0, length, position);
  if (bytesRead !== length) {
    const error = new Error('source truncated during bounded history read');
    error.code = 'CTM_HISTORY_SOURCE_CHANGED';
    throw error;
  }
  return buffer;
}

// A boundary points at the first byte in the following block.  If that byte is
// a continuation byte, move it to the codepoint's lead byte.  Calling this for
// both sides makes neighbouring blocks use precisely the same seam.
function utf8BoundaryBefore(fd, boundary, snapshotEnd, fileOps) {
  if (boundary <= 0 || boundary >= snapshotEnd) return boundary;
  const probeStart = Math.max(0, boundary - MAX_UTF8_BACKTRACK);
  const probe = readAt(fd, probeStart, Math.min(MAX_UTF8_BACKTRACK + 1, snapshotEnd - probeStart), fileOps);
  let cursor = boundary - probeStart;
  if (cursor >= probe.length || (probe[cursor] & UTF8_CONTINUATION_MASK) !== UTF8_CONTINUATION) return boundary;
  while (cursor > 0 && (probe[cursor] & UTF8_CONTINUATION_MASK) === UTF8_CONTINUATION) cursor -= 1;
  return probeStart + cursor;
}

function rawUnit(start, end, bytes) {
  return {
    start,
    end,
    text: bytes.toString('utf8'),
    representation: 'raw-provider-record',
    role: 'system',
    ordinal: start,
  };
}

function contentText(content, types) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(block => block && types.has(block.type) && typeof block.text === 'string')
    .map(block => block.text).join('\n').trim();
}

function commandText(command) {
  return Array.isArray(command) ? command.map(String).join(' ') : String(command || '');
}

function summaryText(value) {
  if (typeof value === 'string') return value;
  return Array.isArray(value) ? value.filter(text => typeof text === 'string').join('\n') : '';
}

function durationMs(value) {
  if (Number.isFinite(value)) return Number(value);
  if (!value || typeof value !== 'object') return undefined;
  const seconds = value.secs ?? value.seconds;
  const nanos = value.nanos ?? value.nanoseconds ?? 0;
  return Number.isFinite(Number(seconds)) && Number.isFinite(Number(nanos))
    ? Math.round(Number(seconds) * 1000 + Number(nanos) / 1e6) : undefined;
}

// The status a CommandExecution result carries: the one conversion both the small path and a folded oversized record use.
function commandStatus(item) {
  return {
    exitCode: item.exit_code != null && Number.isFinite(Number(item.exit_code)) ? Number(item.exit_code) : undefined,
    durationMs: durationMs(item.duration),
  };
}

function visibleToolOutput(payload) {
  const source = payload?.output ?? payload?.error;
  const output = typeof source === 'string' ? source
    : (source?.message && typeof source.message === 'string' ? source.message
      : (source == null ? '' : JSON.stringify(source)));
  return normalizeVisibleToolOutput(output).text;
}

function semanticMessage(role, text, timestamp, metadata) {
  return text ? { role, text, timestamp, metadata } : null;
}

function restoreTruncatedStructuredMessages(entry, messages) {
  const p = entry.payload || {};
  let parsedArgs;
  if (typeof p.arguments === 'string') {
    try { parsedArgs = JSON.parse(p.arguments); } catch { /* expected: opaque tool arguments */ }
  } else if (p.arguments && typeof p.arguments === 'object') parsedArgs = p.arguments;
  for (const message of messages) {
    if (!message?.metadata?.truncated) continue;
    const kind = message.metadata.kind;
    let text = '';
    if (p.type === 'reasoning' && kind === 'reasoning') {
      const summary = contentText(p.summary, new Set(['summary_text'])) || contentText(p.content, new Set(['summary_text']));
      text = summary && `[Reasoning]\n${summary}`;
    } else if (p.type === 'function_call' && kind === 'shell' && parsedArgs?.command != null) {
      text = `[Shell] ${commandText(parsedArgs.command)}`;
      message.metadata.command = commandText(parsedArgs.command);
    } else if ((p.type === 'function_call' || p.type === 'custom_tool_call') && kind === 'tool_call') {
      const input = p.type === 'custom_tool_call' ? p.input : p.arguments;
      const args = typeof input === 'string' ? input : JSON.stringify(input);
      text = `[Tool: ${message.metadata.tool || p.name || 'tool'}]${args ? `\n${args}` : ''}`;
      message.metadata.argsPreview = args;
    } else if (entry.type === 'compacted' && kind === 'compact_summary' && typeof p.message === 'string') text = p.message;
    else if (p.type === 'local_shell_call' && (kind === 'shell' || kind === 'patch')) {
      const command = commandText(p.action?.command);
      text = command && `[Shell] ${command}`;
      message.metadata.command = command;
    } else if (p.type === 'custom_tool_call' && kind === 'patch' && typeof p.input === 'string') {
      text = `[Patch]\n${p.input}`;
    } else if (p.type === 'web_search_call') {
      text = `[Web search] ${p.action?.query || p.query || 'web search'}`;
    }
    else if (p.type === 'function_call' && kind === 'patch') {
      const patch = parsedArgs?.patch ?? parsedArgs?.patch_text ?? parsedArgs?.command ?? p.arguments;
      if (typeof patch === 'string') text = `[Patch]\n${patch}`;
    }
    if (text) {
      message.text = text;
      delete message.metadata.truncated;
      delete message.metadata.originalBytes;
    }
  }
  return messages.filter(message => !message?.metadata?.truncated
    || (p.type === 'function_call_output' || p.type === 'custom_tool_call_output')
      && message?.metadata?.kind === 'tool_result');
}

// The text parts of an item's content: Codex writes a paginated rollout's AgentMessage parts as `Text`.
const AGENT_TEXT_TYPES = new Set(['text', 'output_text']);
const ITEMS_AGENT_TEXT_TYPES = new Set(['Text', 'text', 'output_text']);

const cellMessage = (text, timestamp, metadata) => ({ role: 'system', text, timestamp, metadata });

// The cell an items-lane item draws when the rows are rendered: ONE message per item, its
// fields in metadata for the renderer's owned shape and a plain text for a reader that falls back. null:
// this item type is drawn by the generic switch below (or not at all). `timing` carries the record
// payload's own start/complete stamps (`started_at_ms`/`completed_at_ms`) for the cells that draw a span.
function ownedCellMessages(item, timestamp, common, timing = {}) {
  switch (item.type) {
    case 'Reasoning': case 'CollabAgentToolCall':
      return { classification: 'non_display', messages: [] };
    case 'FileChange': {
      // Only a completed change with at least one file is a cell; the rows come from the model (codex-file-change).
      const files = fileChangeModels(item);
      if (!files.length) return { classification: 'non_display', messages: [] };
      return { classification: 'display', messages: [cellMessage(`[Patch] ${files.map(file => file.path).join(', ')}`, timestamp, { ...common, kind: 'file_change', files })] };
    }
    case 'CommandExecution': {
      const command = execScript(item.command);
      const output = normalizeCellOutput(firstOutput(item));
      return { classification: 'display', messages: [cellMessage(
        `[Shell] ${command}${output ? `\n[Tool result]\n${output}` : ''}`, timestamp,
        { ...common, kind: 'exec', command, output, status: typeof item.status === 'string' ? item.status : undefined, ...commandStatus(item) })] };
    }
    case 'McpToolCall': {
      const failed = item.status === 'failed' || item.result?.isError === true;
      const error = typeof item.error?.message === 'string' ? item.error.message : '';
      const content = Array.isArray(item.result?.content)
        ? item.result.content.filter(part => part && part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '';
      const fromError = failed && error !== '';
      const output = normalizeCellOutput(fromError ? error : content);
      const tool = [item.server, item.tool].filter(Boolean).join('.');
      return { classification: 'display', messages: [cellMessage(
        `[Tool: ${tool}]${output ? `\n${output}` : ''}`, timestamp,
        { ...common, kind: 'mcp', server: item.server, tool: item.tool, failed, fromError, output })] };
    }
    case 'Extension': {
      if (item.kind !== 'web.search') return { classification: 'non_display', messages: [] };
      const queries = Array.isArray(item.action?.queries) ? item.action.queries.filter(text => typeof text === 'string' && text) : [];
      const query = queries.length ? queries.join(', ')
        : [item.action?.query, item.query].find(text => typeof text === 'string' && text) || '';
      return { classification: 'display', messages: [cellMessage(`[Web search] ${query}`, timestamp, { ...common, kind: 'web_search', query })] };
    }
    case 'SubAgentActivity': {
      const path = typeof item.agent_path === 'string' ? item.agent_path : '';
      return { classification: 'display', messages: [cellMessage(`[Sub-agent ${item.kind}] ${path}`, timestamp, { ...common, kind: 'sub_agent', activity: item.kind, path })] };
    }
    case 'ImageView': {
      const path = typeof item.path === 'string' ? item.path : '';
      return { classification: 'display', messages: [cellMessage(`[Image] ${path}`, timestamp, { ...common, kind: 'image_view', path })] };
    }
    case 'ContextCompaction':
      return { classification: 'display', messages: [cellMessage('[Context compacted]', timestamp, { ...common, kind: 'compact_boundary',
        startedAtMs: timing.startedAtMs, completedAtMs: timing.completedAtMs })] };
    default:
      return null;
  }
}

// The output a CommandExecution carries: formatted, else aggregated, else stdout and stderr joined.
function firstOutput(item) {
  return [item.formatted_output, item.aggregated_output].find(text => typeof text === 'string' && text)
    || [item.stdout, item.stderr].filter(text => typeof text === 'string' && text).join('\n');
}

function completedItemMessages(entry, { lane = 'legacy', owned = false } = {}) {
  const item = entry.payload?.item;
  if (!item || typeof item !== 'object') return { classification: 'unsupported', messages: [] };
  const timestamp = entry.timestamp || '';
  const common = { provider: 'codex', callId: item.id || undefined, turnId: entry.payload?.turn_id || undefined };
  if (owned) {
    // A ContextCompaction spans its own `started_at_ms`/`completed_at_ms` (they sit beside `item` on the
    // payload, not inside it); the renderer draws that span as the TUI's `· Ns` suffix.
    const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
    const timing = { startedAtMs: number(entry.payload?.started_at_ms), completedAtMs: number(entry.payload?.completed_at_ms) };
    const cell = ownedCellMessages(item, timestamp, common, timing);
    if (cell) return cell;
  }
  switch (item.type) {
    case 'UserMessage': {
      const text = codexMessageFromEntry({ type: 'response_item', payload: {
        type: 'message', role: 'user', content: item.content,
      } })?.text || '';
      return { classification: 'display', messages: [semanticMessage('user', text, timestamp, common)].filter(Boolean) };
    }
    case 'AgentMessage': {
      const text = contentText(item.content, lane === 'items' ? ITEMS_AGENT_TEXT_TYPES : AGENT_TEXT_TYPES);
      return { classification: 'display', messages: [semanticMessage('assistant', text, timestamp, { ...common, phase: item.phase || undefined })].filter(Boolean) };
    }
    case 'Reasoning': {
      const text = summaryText(item.summary_text)
        || contentText(item.summary, new Set(['summary_text']));
      return { classification: 'display', messages: [semanticMessage('system', text && `[Reasoning]\n${text}`, timestamp, { ...common, kind: 'reasoning' })].filter(Boolean) };
    }
    case 'CommandExecution': {
      const command = commandText(item.command || item.parsed_cmd);
      const output = typeof item.formatted_output === 'string' ? item.formatted_output
        : (typeof item.aggregated_output === 'string' ? item.aggregated_output
          : [item.stdout, item.stderr].filter(text => typeof text === 'string' && text).join('\n'));
      const messages = [
        semanticMessage('system', command && `[Shell] ${command}`, timestamp, { ...common, kind: 'shell', command }),
        semanticMessage('system', output && `[Tool result]\n${output}`, timestamp, {
          ...common, kind: 'tool_result', ...commandStatus(item),
        }),
      ].filter(Boolean);
      return { classification: 'display', messages };
    }
    case 'McpToolCall': {
      const tool = [item.server, item.tool].filter(Boolean).join(':')
        || String(item.name || item.tool_name || item.server_name || 'MCP tool');
      const args = item.arguments == null ? '' : (typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments));
      const output = visibleToolOutput(item);
      return { classification: 'display', messages: [
        semanticMessage('system', `[Tool: ${tool}]${args ? `\n${args}` : ''}`, timestamp, { ...common, kind: 'tool_call', tool }),
        semanticMessage('system', output && `[Tool result: ${tool}]\n${output}`, timestamp, { ...common, kind: 'tool_result', tool }),
      ].filter(Boolean) };
    }
    case 'SubAgentActivity':
      return { classification: 'non_display', messages: [] };
    default:
      return { classification: 'unsupported', messages: [] };
  }
}

// The turn separator an items-lane task_complete draws: its fields only, the label is the renderer's.
function turnSeparatorMessages(entry) {
  const payload = entry.payload || {};
  // a turn that ended in an error is the red notice, not the separator
  if (typeof payload.error?.message === 'string' && payload.error.message) return turnNoticeMessages(entry, payload.error.message);
  const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
  return { classification: 'display', messages: [cellMessage('[Turn complete]', entry.timestamp || '', {
    provider: 'codex', turnId: payload.turn_id || undefined, kind: 'turn_separator',
    completedAt: number(payload.completed_at), durationMs: number(payload.duration_ms),
  })] };
}

// The red row Codex redraws for an interrupted turn (`error` omitted) or a turn that ended in an error.
function turnNoticeMessages(entry, error) {
  return { classification: 'display', messages: [cellMessage('[Turn notice]', entry.timestamp || '', {
    provider: 'codex', turnId: entry.payload?.turn_id || undefined, kind: 'turn_notice', ...(error ? { error } : {}),
  })] };
}

// 'items': the rollout's first record is a session_meta whose history_mode is "paginated", so only item
// records and compacted are display records. Anything else, including any failure to read or parse the
// first record, is 'legacy'. Reads the first record only: a record that fits one block is parsed whole,
// a larger one (real session_meta records carry long instructions) is answered through its field index.
// `cwd` is that record's payload.cwd (undefined when it has none or it is longer than the index decodes).
function readCodexSessionHeader(fd, { snapshotEnd, fileOps = fs, shouldCancel } = {}) {
  try {
    const snapshot = asSafeNonNegativeInteger(snapshotEnd, 'snapshotEnd');
    const head = readAt(fd, 0, Math.min(MAX_BLOCK_BYTES, snapshot), fileOps);
    const newline = head.indexOf(0x0a);
    let first;
    if (newline >= 0 || snapshot <= MAX_BLOCK_BYTES) {
      const entry = JSON.parse(head.subarray(0, newline >= 0 ? newline : head.length).toString('utf8'));
      first = { type: entry?.type, historyMode: entry?.payload?.history_mode, cwd: entry?.payload?.cwd };
    } else first = firstRecordHeader(fd, { from: head.length, snapshotEnd: snapshot, fileOps, shouldCancel });
    const cwd = first.type === 'session_meta' && typeof first.cwd === 'string' && first.cwd ? first.cwd : undefined;
    return { lane: first.type === 'session_meta' && first.historyMode === 'paginated' ? 'items' : 'legacy', cwd };
  } catch (error) {
    if (error?.code === 'CTM_READ_POOL_REQUEST_CANCELLED') throw error; // RETHROW: a cancelled request is not a lane answer
    return { lane: 'legacy', cwd: undefined }; // HANDLE: an unreadable or unparseable first record is a rollout with no paginated marker
  }
}

function readCodexLane(fd, options = {}) {
  return readCodexSessionHeader(fd, options).lane;
}

// `owned` (items lane, rendered): an item draws the one cell Codex's own view draws, not today's separate rows.
function classifyCodexEntry(entry, { lane = 'legacy', owned = false } = {}) {
  if (!entry || typeof entry !== 'object') return { classification: 'unsupported', messages: [] };
  if (new Set(['session_meta', 'turn_context', 'token_count', 'lifecycle', 'rollout_meta', 'token_usage_record', 'world_state']).has(entry.type)) {
    return { classification: 'non_display', messages: [] };
  }
  // Items lane: the item records are the only display records; the response_item and event_msg
  // copies of a prompt, a reply or a tool call are the same content again, and a compacted record is
  // drawn by its ContextCompaction item. task_complete is the turn separator (rendered reader only).
  if (lane === 'items' && owned && entry.type === 'event_msg' && entry.payload?.type === 'task_complete') return turnSeparatorMessages(entry);
  if (lane === 'items' && owned && entry.type === 'event_msg' && entry.payload?.type === 'turn_aborted' && entry.payload.reason === 'interrupted') return turnNoticeMessages(entry, '');
  if (lane === 'items' && !(entry.type === 'event_msg' && entry.payload?.type === 'item_completed')) {
    return { classification: 'non_display', messages: [] };
  }
  if (entry.type === 'response_item' && entry.payload?.type === 'message'
      && ['developer', 'system'].includes(entry.payload.role)) return { classification: 'non_display', messages: [] };
  if (entry.type === 'event_msg' && entry.payload?.type === 'agent_message') {
    const text = contentText(entry.payload.message?.content || entry.payload.content, new Set(['text', 'output_text']))
      || String(entry.payload.message || '');
    return { classification: 'display', messages: [semanticMessage('assistant', text, entry.timestamp || '', { provider: 'codex' })].filter(Boolean) };
  }
  if (entry.type === 'event_msg' && entry.payload?.type === 'task_complete' && entry.payload.last_agent_message) {
    return { classification: 'non_display', messages: [] };
  }
  if (entry.type === 'event_msg' && entry.payload?.type === 'item_completed') return completedItemMessages(entry, { lane, owned });
  if (entry.type === 'response_item' && entry.payload?.type === 'reasoning'
      && !contentText(entry.payload.summary, new Set(['summary_text']))) {
    return { classification: 'non_display', messages: [] };
  }
  const direct = codexMessageFromEntry(entry);
  // The capture parser also accepts raw reasoning content for ingestion. The
  // history UI deliberately admits only the provider's public summary field.
  const structuredEntry = entry.type === 'response_item' && entry.payload?.type === 'reasoning'
    ? { ...entry, payload: { ...entry.payload, content: [] } } : entry;
  const structured = direct ? [direct] : codexStructuredMessageFromEntry(structuredEntry);
  let messages = (Array.isArray(structured) ? structured : (structured ? [structured] : []));
  messages = restoreTruncatedStructuredMessages(entry, messages);
  if (messages.length) {
    if (entry.payload?.type === 'function_call_output' || entry.payload?.type === 'custom_tool_call_output') {
      const full = visibleToolOutput(entry.payload);
      for (const message of messages) {
        if (message?.metadata?.kind === 'tool_result' && full) message.text = `[Tool result]\n${full}`;
        if (message?.metadata?.kind === 'tool_result' && full) {
          delete message.metadata.truncated;
          delete message.metadata.originalBytes;
        }
      }
    }
    return { classification: 'display', messages };
  }
  return { classification: 'unsupported', messages: [] };
}

// A display unit's text becomes the TUI-parity rows the cold-resume seed shows.
// Untrusted text is made inert BEFORE rendering so the only escape sequences in a rendered row are
// the renderer's own SGR styling; the sweep after rendering is the belt to that brace.
const INERT_INPUT_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const RENDERED_ROW_RE = /(\u001b\[[0-9;]*m)|[\u0000-\u001f\u007f-\u009f]/g;
function inertText(value, depth = 0) {
  if (typeof value === 'string') return value.replace(/\t/g, '    ').replace(INERT_INPUT_RE, '�');
  if (depth > 4 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => inertText(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, inertText(item, depth + 1)]));
}

// The renderer's own kind for a display unit (the same derivation renderOneMessage uses).
function unitKind(unit) {
  return unit.metadata?.kind || (unit.role === 'user' ? 'user' : unit.role === 'assistant' ? 'assistant' : 'text');
}

// -> null when the renderer does not know the message kind (caller keeps the plain semantic
// unit), otherwise the unit with `representation: 'rendered'` and its rows joined by '\n'.
// A known-empty render (an empty reasoning block) yields undefined: the unit shows nothing.
// The rows carry NO trailing separator: separateRenderedUnits adds it once the neighbour is known.
function renderUnit(unit, render, lane = 'legacy') {
  const message = { role: unit.role, text: inertText(unit.text), timestamp: unit.timestamp,
    ...(unit.metadata ? { metadata: inertText(unit.metadata) } : {}) };
  // The rollout's own session cwd reaches BOTH lanes — a legacy-lane local file link draws the
  // same cwd-relative target Codex's screen draws; `shape`/`tzOffsetMinutes` stay items-only.
  const out = renderCodexHistoryAnsi([message], { cols: render.cols, cliVersion: render.cliVersion || '', fidelity: true,
    cwd: render.cwd, ...(lane === 'items' ? { shape: 'owned', tzOffsetMinutes: render.tzOffsetMinutes } : {}) });
  if (out.fallbackCount > 0) return null;
  const lines = out.ansi.split('\r\n').map(line => line.replace(RENDERED_ROW_RE, (match, sgr) => (sgr ? match : '�')));
  while (lines.length && lines.at(-1) === '') lines.pop();
  if (!lines.length) return undefined;
  const promptText = promptTextOf(unit); // the ORIGINAL text, before it is replaced by rendered ANSI
  return { ...unit, text: lines.join('\n'), representation: 'rendered', ...(promptText !== undefined ? { promptText } : {}) };
}

// The blank rows between two consecutive display units live at the end of the EARLIER unit, exactly
// as the renderer pads them in one call: max(earlier.blankAfter, later.blankBefore). `nextKind` is the
// kind of the next display unit in file order (null/undefined: none is known, the unit keeps its own
// blankAfter), so a unit's rows never depend on where a block or window boundary falls.
function separateRenderedUnit(unit, nextKind, render, lane = 'legacy') {
  const { table } = pickStyleTable(render.cliVersion || '', lane === 'items' ? 'owned' : 'classic');
  const after = blankRows(table[unitKind(unit)]?.blankAfter);
  const before = nextKind ? blankRows(table[nextKind]?.blankBefore) : 0;
  const separated = Math.max(after, before);
  return separated ? { ...unit, text: unit.text + '\n'.repeat(separated + 1) } : unit;
}

// The one unit a record the reader cannot read draws. It is a pure function of the record's two
// offsets, so every block alignment shows the same unit; only the block owning the record's first byte emits it.
// Rendered, it is the renderer's `unknown` style (dim '· ' prefix and dim body).
function placeholderUnit(start, end, render) {
  const text = `· record not shown (${Math.ceil((end - start) / 1024)} KB)`;
  const unit = { start, end, text, representation: 'semantic', role: 'system', ordinal: start, metadata: { kind: 'unknown' } };
  if (!render) return unit;
  const { prefix, prefixSgr, bodySgr } = pickStyleTable(render.cliVersion || '').table.unknown;
  const dim = (part, codes) => `${sgr(codes)}${part}${sgr([0])}`;
  return { ...unit, text: dim(prefix, prefixSgr) + dim(text.slice(prefix.length), bodySgr), representation: 'rendered' };
}

function displayUnits(entry, start, end, render, lane = 'legacy') {
  // Small bytes do not imply shallow structure (e.g. thousands of nested
  // arrays). Bound the capture parser's recursive helpers before invoking them.
  const pending = [{ value: entry, depth: 0 }];
  while (pending.length) {
    const { value, depth } = pending.pop();
    if (!value || typeof value !== 'object') continue;
    if (depth > 96) {
      const error = new Error('Codex record nesting exceeds projection limit');
      error.code = 'CTM_CODEX_DEPTH_LIMIT'; error.retryable = true; throw error;
    }
    for (const child of Object.values(value)) if (child && typeof child === 'object') pending.push({ value: child, depth: depth + 1 });
  }
  const decoded = classifyCodexEntry(entry, { lane, owned: lane === 'items' && !!render });
  const candidates = decoded.messages;
  if (decoded.classification !== 'display') return [];
  const units = candidates.filter(message => message && typeof message.text === 'string').map((message, messageIndex) => {
    const metadata = message.metadata && typeof message.metadata === 'object' ? { ...message.metadata } : undefined;
    const payload = entry.payload;
    if (metadata && (metadata.kind === 'tool_call' || metadata.kind === 'shell') && payload
        && Object.prototype.hasOwnProperty.call(payload, 'arguments')) {
      metadata.argsPreview = typeof payload.arguments === 'string'
        ? payload.arguments
        : JSON.stringify(payload.arguments);
    }
    const args = metadata?.argsPreview;
    const visibleText = args && metadata?.kind === 'tool_call' && !String(message.text).includes(String(args))
      ? `${message.text}\n${args}` : message.text;
    return {
      start,
      end,
      text: visibleText,
      representation: 'semantic',
      role: message.role || 'system',
      // The record byte start remains readable in diagnostics while the suffix
      // distinguishes multiple display messages emitted by one record.
      ordinal: start + messageIndex,
      ...(message.timestamp ? { timestamp: message.timestamp } : {}),
      ...(metadata ? { metadata } : {}),
    };
  });
  if (!render) return units;
  // Rendered rows are un-separated here; readRawHistoryBlock adds the blank rows once it knows each
  // unit's successor (separateRenderedUnit).
  return units.flatMap((unit) => {
    const rendered = renderUnit(unit, render, lane);
    return rendered === undefined ? [] : [rendered || unit];
  });
}

function completeRecordsInSpan(bytes, absoluteStart, maxRecordBytes) {
  const records = [];
  let cursor = absoluteStart === 0 ? 0 : (() => {
    const firstNewline = bytes.indexOf(0x0a);
    return firstNewline < 0 ? bytes.length : firstNewline + 1;
  })();
  while (cursor < bytes.length) {
    const newline = bytes.indexOf(0x0a, cursor);
    if (newline < 0) break;
    const end = newline + 1;
    if (end - cursor <= maxRecordBytes) {
      records.push({
        start: absoluteStart + cursor,
        end: absoluteStart + end,
        bytes: bytes.subarray(cursor, end),
      });
    }
    cursor = end;
  }
  return records;
}

function rawGaps(start, end, covered, bytes, sourceStart) {
  const intervals = covered
    .map(range => ({ start: Math.max(start, range.start), end: Math.min(end, range.end) }))
    .filter(range => range.end > range.start)
    .sort((a, b) => a.start - b.start);
  const units = [];
  let cursor = start;
  for (const range of intervals) {
    if (range.start > cursor) units.push(rawUnit(cursor, range.start,
      bytes.subarray(cursor - sourceStart, range.start - sourceStart)));
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < end) units.push(rawUnit(cursor, end, bytes.subarray(cursor - sourceStart, end - sourceStart)));
  return units;
}

// Forward peek for the kind of the first display unit at or after `from` (a record boundary). It reads
// whole records in chunks of `width` bytes and is bounded by PEEK_RECORDS records / PEEK_BYTES bytes
// measured from `from`, so the answer is a pure function of the file content, never of where a block
// or window ends. null: no display unit within the bound or before `snapshot`, or the next record
// cannot be classified (oversized, malformed, nested past the projection limit): the caller then keeps
// the unit's own blankAfter, exactly as it does for an in-block oversized or raw neighbour.
const PEEK_RECORDS = 32;
const PEEK_BYTES_FACTOR = 4;
function peekNextUnitKind(fd, from, snapshot, width, fileOps, render, lane = 'legacy') {
  const limit = Math.min(snapshot, from + PEEK_BYTES_FACTOR * width);
  let position = from;
  let records = 0;
  while (position < limit) {
    const chunk = readAt(fd, position, Math.min(width, limit - position), fileOps);
    let cursor = 0;
    for (let newline = chunk.indexOf(0x0a, cursor); newline >= 0; newline = chunk.indexOf(0x0a, cursor)) {
      if (newline + 1 - cursor > width || records >= PEEK_RECORDS) return null;
      records += 1;
      let entry;
      try { entry = JSON.parse(chunk.subarray(cursor, newline).toString('utf8')); } catch { return null; /* expected: malformed line is a raw unit, not a neighbour */ }
      if (!entry || typeof entry !== 'object') return null;
      let shown;
      try { shown = displayUnits(entry, position + cursor, position + newline + 1, render, lane); } catch (error) {
        if (UNREADABLE_CODES.has(error?.code)) return null; /* expected: the owning block draws its placeholder */
        throw error;
      }
      if (shown.length) return unitKind(shown[0]);
      cursor = newline + 1;
    }
    if (!cursor) return null; // no complete record inside one chunk: oversized, or an unfinished tail
    position += cursor;
  }
  return null;
}

function readRawHistoryBlock(fd, {
  blockIndex,
  snapshotEnd,
  blockBytes = 32_768,
  fileOps = fs,
  shouldCancel,
  render,
  lane = 'legacy',
} = {}) {
  const originalFileOps = fileOps;
  let actualBytesRead = 0;
  fileOps = { ...fileOps, readSync(...args) {
    const count = originalFileOps.readSync(...args);
    actualBytesRead += Math.max(0, Number(count) || 0);
    return count;
  } };
  const index = asSafeNonNegativeInteger(blockIndex, 'blockIndex');
  const snapshot = asSafeNonNegativeInteger(snapshotEnd, 'snapshotEnd');
  const requestedWidth = asSafeNonNegativeInteger(blockBytes, 'blockBytes');
  const width = Math.min(MAX_BLOCK_BYTES, requestedWidth);
  if (!width) throw new TypeError('blockBytes must be greater than zero');
  if (index > Math.floor(Number.MAX_SAFE_INTEGER / width)) throw new TypeError('blockIndex is too large');
  const nominalStart = Math.min(snapshot, index * width);
  const nominalEnd = Math.min(snapshot, (index + 1) * width);
  const start = utf8BoundaryBefore(fd, nominalStart, snapshot, fileOps);
  const end = utf8BoundaryBefore(fd, nominalEnd, snapshot, fileOps);
  // One logical block on either side establishes normal-sized record bounds.
  // The streaming helper resolves oversized records separately; a cold lookup
  // may scan the containing record, with bounded buffers and cancellation.
  const spanStart = Math.max(0, start - width);
  const spanEnd = Math.min(snapshot, end + width);
  const span = readAt(fd, spanStart, spanEnd - spanStart, fileOps);
  // A complete small record belongs to one block. Larger records instead emit
  // only the semantic field fragments owned by each intersecting block.
  const records = completeRecordsInSpan(span, spanStart, width);
  const covered = [];
  const units = [];
  const foldedRecordEnd = new Map(); // folded oversized tool outputs -> the end of their record
  const recordUnits = new Set(); // units of complete small records: the only ones that count as a neighbour
  for (const record of records) {
    if (record.end <= start || record.start >= end) continue;
    // Known, small records have one owner even when they cross a logical seam.
    // All other blocks merely reserve their covered intersection so it cannot
    // reappear as a raw JSON fragment.
    covered.push(record);
    // The logical seam may move before the nominal byte multiple to preserve a
    // UTF-8 codepoint. Ownership follows that actual interval, not floor(offset/width).
    if (record.start < start) continue;
    const text = record.bytes.subarray(0, record.bytes.length - 1).toString('utf8');
    let entry;
    try { entry = JSON.parse(text); } catch { entry = null; }
    const parsed = entry && typeof entry === 'object';
    let displayed;
    try {
      displayed = parsed ? displayUnits(entry, record.start, record.end, render, lane) : null;
    } catch (error) {
      if (!UNREADABLE_CODES.has(error?.code)) throw error; // RETHROW: not an unreadable record
      units.push(placeholderUnit(record.start, record.end, render)); // HANDLE: one placeholder unit for the record
      continue;
    }
    if (displayed) { units.push(...displayed); for (const unit of displayed) recordUnits.add(unit); }
    else if (!parsed) units.push(rawUnit(record.start, record.end, record.bytes));
  }
  // Remaining intervals belong to oversized records.  Project their selected
  // display fields instead of exposing transport JSON; malformed historical
  // plaintext remains a truthful raw fragment.
  const gaps = rawGaps(start, end, covered, span, spanStart);
  for (const gap of gaps) {
    const projected = projectCodexSpan(fd, {
      start: gap.start, end: gap.end, snapshotEnd: snapshot, fileOps, shouldCancel, fold: !!render, lane, absorb: true,
    });
    if (projected.raw) { units.push(gap); continue; }
    for (const { recordStart, recordEnd } of projected.unreadable || []) units.push(placeholderUnit(recordStart, recordEnd, render));
    for (const { fold, ...unit } of projected.units) {
      if (!fold) {
        // An oversized user message arrives as plain semantic fragments, one per intersecting block: only the
        // fragment holding the field's first byte (start === ordinal) opens the prompt.
        const promptText = unit.start === unit.ordinal ? promptTextOf(unit) : undefined;
        units.push(promptText !== undefined ? { ...unit, promptText } : unit);
        continue;
      }
      if (lane === 'items') {
        // An oversized item is one cell (command or tool call), already folded to its tail by the projection.
        const cell = renderUnit(fold.item ? { ...unit, metadata: { ...unit.metadata, ...commandStatus(fold.item), status: fold.item.status } } : unit, render, lane);
        if (cell) { units.push(cell); foldedRecordEnd.set(cell, fold.recordEnd); }
        continue;
      }
      // An oversized command is one shell row; an oversized tool output folds like a small record's: the head text is rendered once, by the
      // block holding the field's first byte, and the count of the lines it hides rides as metadata.
      const metadata = fold.item ? { ...unit.metadata, ...commandStatus(fold.item) } : unit.metadata;
      const rendered = renderUnit({ ...unit, metadata, text: `${unit.metadata.kind === 'shell' ? '[Shell] ' : '[Tool result]\n'}${unit.text}` }, render);
      if (rendered) { units.push(rendered); foldedRecordEnd.set(rendered, fold.recordEnd); }
    }
  }
  units.sort((a, b) => a.start - b.start || a.end - b.end || a.ordinal - b.ordinal);
  if (render) {
    // One extra bounded read per block, and only when its last unit is a rendered record unit.
    const last = units.at(-1);
    const tailKind = last?.representation === 'rendered'
      ? peekNextUnitKind(fd, foldedRecordEnd.get(last) ?? last.end, snapshot, width, fileOps, render, lane) : null;
    units.forEach((unit, at) => {
      if (unit.representation !== 'rendered') return;
      const next = units[at + 1];
      const nextKind = next ? (recordUnits.has(next) ? unitKind(next) : null) : tailKind;
      units[at] = separateRenderedUnit(unit, nextKind, render, lane);
    });
  }
  return { start, end, units, bytesRead: actualBytesRead };
}

module.exports = { readRawHistoryBlock, readCodexLane, readCodexSessionHeader, codexMessageFromEntry, codexStructuredMessageFromEntry, classifyCodexEntry };
