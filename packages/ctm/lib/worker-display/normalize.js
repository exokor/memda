'use strict';
/**
 * Worker event normalizer: Claude `--output-format stream-json` and Codex `exec --json`
 * records (plus stray non-JSON stderr lines) -> provider-neutral WorkerEntry[].
 * Pure data layer: no ANSI, no I/O.
 *
 * @typedef {{ action: string, target: string, searchPath?: string }} WorkerSegment
 * @typedef {{
 *   kind: 'session'|'assistant_text'|'tool'|'retry'|'error'|'finished'|'notice',
 *   id: string,                 // tool-use id / item id / message.id:index; '' for session/finished
 *   parentId: string,           // Claude parent_tool_use_id, else ''
 *   text?: string,              // assistant_text, notice, error, retry message, finished result text
 *   model?: string, cwd?: string, sessionId?: string,   // session
 *   tool?: {
 *     name: string,
 *     action: 'read'|'list'|'search'|'command'|'edit'|'mcp'|'web'|'todo'|'agent'|'other',
 *     status: 'running'|'success'|'failed',
 *     target: string,
 *     command?: string, searchPath?: string,
 *     segments?: WorkerSegment[],        // every classified segment of an exploration shell command
 *     exitCode?: number|null, noMatches?: boolean,
 *     output?: string,                   // <= 64 KiB, cleanText'd
 *     added?: number, removed?: number, diff?: string[],
 *     created?: boolean, deleted?: boolean,
 *     todos?: {text: string, done: boolean}[],
 *   },
 *   usage?: { durationMs?: number, numTurns?: number, costUsd?: number, tools?: number, tokens?: number,
 *             inputTokens?: number, outputTokens?: number, subtype?: string, isError?: boolean },
 *   retry?: { attempt?: number, max?: number, status?: string },
 * }} WorkerEntry
 */

const { classifyShellCommand } = require('./classify-command');
const {
  MAX_DISPLAY_BYTES, MAX_KEYS, cleanText, capText, oneLine, capMessage, tailText, object, remember, digest, boundedMapSet,
} = require('./text');

const T = (v) => oneLine(v, 300);
const ID = (v) => cleanText(v == null ? '' : v).slice(0, 200);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const MCP_NAME = /^mcp__(.+?)__(.+)$/;

function createNormalizerState() {
  return {
    emitted: new Set(), toolsById: new Map(), messageDisplayBytes: new Map(),
    lastAssistantText: '', lastAssistantMessageId: '', taskSubjects: new Map(), unknownTypes: Object.create(null),
  };
}

function compact(o) {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}
function entry(kind, id, parentId, extra) { return compact({ kind, id: ID(id), parentId: ID(parentId), ...extra }); }
function bumpUnknown(state, type) {
  const key = oneLine(type || '(none)', 70);
  const map = state.unknownTypes;
  map[key] = (map[key] || 0) + 1;
  const keys = Object.keys(map);
  if (keys.length > MAX_KEYS) delete map[keys[0]];
}
function out(value) { const t = capText(value); return t || undefined; }

function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (typeof b === 'string' ? b : (b && typeof b.text === 'string' ? b.text : ''))).filter(Boolean).join('\n');
}

function segs(command) {
  return classifyShellCommand(command).map((s) => compact({ action: s.action, target: T(s.target), searchPath: s.searchPath === undefined ? undefined : T(s.searchPath) }));
}
/** Shared Bash / command_execution classification. */
function shellFields(command) {
  const segments = segs(command);
  const exploration = segments.length > 0 && segments.every((s) => s.action !== 'command');
  const command_ = capText(command, 8192);
  if (!exploration) return { action: 'command', target: segments.length === 1 ? oneLine(segments[0].target, 150) : oneLine(command, 150), command: command_, all: segments };
  const first = segments[0];
  return { action: first.action, target: first.target, searchPath: first.searchPath, command: command_, segments, all: segments };
}
function patchLines(structuredPatch) {
  const lines = [];
  for (const hunk of Array.isArray(structuredPatch) ? structuredPatch : []) {
    for (const l of Array.isArray(object(hunk).lines) ? hunk.lines : []) if (typeof l === 'string' && /^[+-]/.test(l)) lines.push(l);
  }
  return lines;
}
function countLines(text) {
  const s = String(text == null ? '' : text);
  if (!s) return 0;
  return s.split('\n').length - (s.endsWith('\n') ? 1 : 0);
}
function toolEntry(id, parentId, tool, extra) {
  return entry('tool', id, parentId, { ...extra, tool: compact({ ...tool, name: oneLine(tool.name || 'tool', 70) }) });
}

/* ------------------------------ Claude ------------------------------ */

function claudeResult(state, record, block) {
  const id = ID(block.tool_use_id);
  const failed = !!block.is_error;
  if (!remember(state, `claude-tool:${id}:done:${failed}`)) return null;
  const known = state.toolsById.get(id) || { name: 'tool', input: {}, parentId: '' };
  const name = String(known.name || 'tool');
  const input = object(known.input);
  const tur = record.tool_use_result;
  const tr = object(tur);
  const text = typeof tur === 'string' ? tur : blockText(block.content);
  const status = failed ? 'failed' : 'success';
  const parentId = record.parent_tool_use_id || known.parentId || '';
  const base = { name, status };
  const mk = (tool, extra) => toolEntry(id, parentId, { ...base, ...tool }, extra);
  const failOut = failed ? out(text) : undefined;

  if (name === 'Bash') {
    const { all, ...f } = shellFields(input.command);
    let output;
    let exitCode;
    if (typeof tur === 'string' || typeof tur !== 'object' || tur === null) {
      output = out(String(text).replace(/^Error: /, ''));
      const m = /Exit code (\d+)/.exec(text);
      if (m) exitCode = Number(m[1]);
    } else {
      const parts = [cleanText(tr.stdout), cleanText(tr.stderr)];
      if (failed) parts.reverse();
      output = out(parts.filter(Boolean).join('\n'));
    }
    return mk({ ...f, status, exitCode, noMatches: tr.returnCodeInterpretation === 'No matches found' ? true : undefined, output });
  }
  switch (name) {
    case 'Read': return mk({ action: 'read', target: T(input.file_path), output: failOut });
    case 'Grep': return mk({ action: 'search', target: T(input.pattern), searchPath: input.path ? T(input.path) : undefined, output: failOut });
    case 'Glob': return mk({ action: 'list', target: T(input.pattern), searchPath: input.path ? T(input.path) : undefined, output: failOut });
    case 'LS': return mk({ action: 'list', target: T(input.path), output: failOut });
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': case 'Write': {
      const lines = patchLines(tr.structuredPatch);
      const target = T(tr.filePath || input.file_path || input.notebook_path);
      const created = name === 'Write' && tr.type === 'create';
      let added = Array.isArray(tr.structuredPatch) ? lines.filter((l) => l[0] === '+').length : undefined;
      let removed = Array.isArray(tr.structuredPatch) ? lines.filter((l) => l[0] === '-').length : undefined;
      if (created) { added = countLines(tr.content !== undefined ? tr.content : input.content); removed = undefined; }
      return mk({ action: 'edit', target, created: created || undefined, added, removed, diff: lines.length ? lines.slice(0, 12).map((l) => cleanText(l).slice(0, 300)) : undefined, output: failOut });
    }
    case 'TodoWrite': {
      const todos = (Array.isArray(input.todos) ? input.todos : []).map((t) => ({ text: oneLine(object(t).content || object(t).text || object(t).subject || '', 200), done: object(t).status === 'completed' }));
      return mk({ action: 'todo', target: oneLine(`${todos.length} todos`, 150), todos, output: failOut });
    }
    case 'TaskCreate': case 'TaskUpdate': {
      const status2 = object(tr.statusChange).to || input.status;
      const created = object(tr.task);
      if (name === 'TaskCreate' && created.id != null && (created.subject || input.subject)) boundedMapSet(state.taskSubjects, String(created.id), created.subject || input.subject);
      return mk({ action: 'todo', target: T(input.subject || created.subject || state.taskSubjects.get(String(input.taskId)) || input.taskId), output: failOut || (status2 ? oneLine(status2, 80) : undefined) });
    }
    case 'Agent': case 'Task': {
      let body = typeof tur === 'object' && tur !== null && Array.isArray(tr.content) ? blockText(tr.content) : text;
      const marker = body.indexOf('The report follows:');
      if (marker >= 0) body = body.slice(body.indexOf('\n', marker) < 0 ? body.length : body.indexOf('\n', marker) + 1).replace(/^ {2}/gm, '');
      const first = cleanText(body).split('\n').map((l) => l.trim()).find(Boolean);
      return mk({
        action: 'agent', target: T(input.description), output: first ? oneLine(first, 300) : undefined,
      }, { usage: compact({ tools: num(tr.totalToolUseCount), tokens: num(tr.totalTokens), durationMs: num(tr.totalDurationMs) }) });
    }
    case 'WebFetch': return mk({ action: 'web', target: T(input.url), output: failOut });
    case 'WebSearch': return mk({ action: 'web', target: T(input.query), output: failOut });
    default: {
      const m = MCP_NAME.exec(name);
      if (m) return mk({ action: 'mcp', target: T(`${m[1]}.${m[2]}`), output: failOut });
      return mk({ action: 'other', target: T(input.command || input.file_path || input.path || input.pattern || input.query || input.url), output: failOut });
    }
  }
}

function normalizeClaudeRecord(state, record) {
  const rec = object(record);
  const type = rec.type;
  const msg = object(rec.message);
  const parent = rec.parent_tool_use_id || '';
  const entries = [];
  if (type === 'assistant') {
    const id = String(msg.id || rec.uuid || '').slice(0, 200);
    if (state.lastAssistantMessageId !== id) { state.lastAssistantMessageId = id; state.lastAssistantText = ''; }
    const content = Array.isArray(msg.content) ? msg.content : [];
    for (let i = 0; i < content.length; i += 1) {
      const block = object(content[i]);
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        if (remember(state, `claude-text:${id}:${i}:${digest(block.text)}`)) {
          entries.push(entry('assistant_text', `${id}:${i}`, parent, { text: capMessage(state, id, block.text) }));
          state.lastAssistantText = tailText(`${state.lastAssistantText}${block.text}`, MAX_DISPLAY_BYTES);
        }
      } else if (block.type === 'tool_use') {
        const toolId = ID(block.id || `${id}:${i}`);
        boundedMapSet(state.toolsById, toolId, { name: String(block.name || 'tool'), input: object(block.input), parentId: parent });
        if ((block.name === 'Agent' || block.name === 'Task') && remember(state, `claude-tool:${toolId}:running`)) {
          entries.push(toolEntry(toolId, parent, { name: block.name, action: 'agent', status: 'running', target: T(object(block.input).description) }));
        }
      }
    }
  } else if (type === 'user') {
    for (const block of Array.isArray(msg.content) ? msg.content : []) {
      if (object(block).type !== 'tool_result') continue;
      const e = claudeResult(state, rec, block);
      if (e) entries.push(e);
    }
  } else if (type === 'system') {
    const sub = String(rec.subtype || '');
    if (sub === 'init') {
      if (remember(state, `claude-session:${ID(rec.session_id)}`)) {
        entries.push(entry('session', '', '', { model: ID(rec.model), cwd: ID(rec.cwd), sessionId: ID(rec.session_id) }));
      }
    } else if (sub === 'compact_boundary') {
      entries.push(entry('notice', '', '', { text: 'context compacted' }));
    } else if (sub === 'api_retry') {
      const attempt = num(rec.retry_attempt || rec.attempt);
      entries.push(entry('retry', '', '', {
        text: rec.message || rec.error ? oneLine(rec.message || rec.error) : undefined,
        retry: compact({ attempt, max: num(rec.max_retries), status: rec.error_status ? oneLine(rec.error_status, 20) : undefined }),
      }));
    } else if (!sub.startsWith('task_') && sub !== 'thinking_tokens') {
      bumpUnknown(state, `system/${sub}`);
    }
  } else if (type === 'result') {
    const result = typeof rec.result === 'string' ? rec.result : '';
    if (!remember(state, `claude-result:${digest(`${rec.subtype || ''}:${result}`)}`)) return entries;
    entries.push(entry('finished', '', '', {
      text: result && !state.lastAssistantText.includes(result) ? capText(result, MAX_DISPLAY_BYTES - 128) : undefined,
      usage: compact({
        durationMs: num(rec.duration_ms), numTurns: num(rec.num_turns), costUsd: num(rec.total_cost_usd),
        subtype: rec.subtype ? oneLine(rec.subtype, 80) : undefined, isError: !!rec.is_error || rec.subtype !== 'success',
      }),
    }));
  } else if (type === 'error') {
    entries.push(entry('error', '', '', { text: oneLine(rec.message || rec.error || 'unknown error') }));
  } else if (type !== 'rate_limit_event' && type !== 'stream_event') {
    bumpUnknown(state, type);
  }
  return entries;
}

/* ------------------------------- Codex ------------------------------ */

function codexItem(state, phase, item) {
  const id = ID(item.id);
  const type = String(item.type || '');
  const started = phase === 'item.started';
  const completed = phase === 'item.completed';
  if (type === 'agent_message') {
    const value = item.text || '';
    if (completed && value && remember(state, `codex-message:${id}:${digest(value)}`)) return [entry('assistant_text', id, '', { text: capText(value) })];
    return [];
  }
  if (type === 'reasoning') return [];
  if (type === 'todo_list') {
    const todos = (Array.isArray(item.items) ? item.items : []).map((t) => ({ text: oneLine(object(t).text, 200), done: !!object(t).completed }));
    if (!remember(state, `codex-todo:${id}:${digest(JSON.stringify(todos))}`)) return [];
    return [toolEntry(id, '', { name: 'todo_list', action: 'todo', status: 'success', target: oneLine(`${todos.length} todos`, 150), todos })];
  }
  if (!started && !completed) return [];
  const phaseKey = (failed) => (started ? 'running' : `done:${failed}`);
  if (type === 'command_execution') {
    const code = typeof item.exit_code === 'number' ? item.exit_code : null;
    const { all, ...f } = shellFields(item.command);
    const failedRaw = completed && (item.status === 'failed' || code > 0);
    const noMatches = completed && failedRaw && code === 1 && all.length > 0 && all.every((s) => s.action === 'search');
    const failed = failedRaw && !noMatches;
    if (!remember(state, `codex-item:${id}:${phaseKey(failed)}`)) return [];
    if (started) return [toolEntry(id, '', { name: 'command_execution', ...f, status: 'running' })];
    return [toolEntry(id, '', { name: 'command_execution', ...f, status: failed ? 'failed' : 'success', exitCode: code, noMatches: noMatches || undefined, output: out(item.aggregated_output) })];
  }
  if (type === 'file_change') {
    if (!completed) return [];
    const failed = item.status === 'failed';
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const result = [];
    for (let i = 0; i < changes.length; i += 1) {
      const c = object(changes[i]);
      if (!remember(state, `codex-item:${id}:${i}:done:${failed}`)) continue;
      result.push(toolEntry(`${id}:${i}`, '', {
        name: 'file_change', action: 'edit', status: failed ? 'failed' : 'success', target: T(c.path),
        created: c.kind === 'add' || undefined, deleted: c.kind === 'delete' || undefined,
      }));
    }
    return result;
  }
  const err = item.error;
  const failed = completed && (!!err || item.status === 'failed');
  if (!remember(state, `codex-item:${id || `${type}:${digest(JSON.stringify(item))}`}:${phaseKey(failed)}`)) return [];
  const status = started ? 'running' : (failed ? 'failed' : 'success');
  const output = failed ? out(object(err).message || err) : undefined;
  if (type === 'mcp_tool_call') return [toolEntry(id, '', { name: type, action: 'mcp', status, target: T(`${item.server || ''}.${item.tool || ''}`), output })];
  if (type === 'web_search') return [toolEntry(id, '', { name: type, action: 'web', status, target: T(item.query), output })];
  if (type === 'collab_tool_call') return [toolEntry(id, '', { name: type, action: 'agent', status, target: T(item.tool), output })];
  bumpUnknown(state, `item.${type}`);
  return [];
}

function normalizeCodexRecord(state, record) {
  const rec = object(record);
  const type = String(rec.type || '');
  if (type === 'thread.started') {
    if (!remember(state, `codex-session:${ID(rec.thread_id)}`)) return [];
    return [entry('session', '', '', { model: '', sessionId: ID(rec.thread_id) })];
  }
  if (type === 'item.started' || type === 'item.completed' || type === 'item.updated') return codexItem(state, type, object(rec.item));
  if (type === 'turn.started') return [];
  if (type === 'turn.completed') {
    const usage = object(rec.usage);
    if (!remember(state, `codex-finished:${digest(JSON.stringify(usage))}`)) return [];
    return [entry('finished', '', '', { usage: compact({ inputTokens: num(usage.input_tokens), outputTokens: num(usage.output_tokens) }) })];
  }
  if (type === 'turn.failed' || type === 'error') {
    return [entry('error', '', '', { text: oneLine(object(rec.error).message || rec.message || 'unknown error') })];
  }
  if (type === 'response.failed') return [entry('error', '', '', { text: oneLine(object(rec.error).message || 'request failed') })];
  if (type.includes('retry') || type.includes('rate_limit')) {
    return [entry('retry', '', '', { text: oneLine(rec.message || object(rec.error).message || type), retry: compact({ attempt: num(rec.attempt), max: num(rec.max_retries) }) })];
  }
  bumpUnknown(state, type);
  return [];
}

/* ---------------------------- Non-JSON lines ---------------------------- */

const TIMESTAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z\s+/;
const CLAUDE_CODE_LINE = /^\[claude-code:([^\]]*)\]\s*(.*)$/s;

function normalizeNonJsonLine(state, line) {
  let text = cleanText(line).trim();
  if (!text) return [];
  text = text.replace(TIMESTAMP, '');
  if (!remember(state, `notice:${digest(text)}`)) return [];
  const m = CLAUDE_CODE_LINE.exec(text);
  if (m) {
    let detail = m[2];
    try {
      const values = Object.values(object(JSON.parse(m[2]))).filter((v) => typeof v === 'string');
      detail = values.join(' ');
    } catch { /* expected: the payload is best-effort JSON; fall back to the raw tail */ }
    return [entry('notice', '', '', { text: oneLine(`claude-code: ${m[1]} ${detail}`, 180) })];
  }
  return [entry('notice', '', '', { text: capText(text) })];
}

module.exports = { createNormalizerState, normalizeClaudeRecord, normalizeCodexRecord, normalizeNonJsonLine };
