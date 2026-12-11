'use strict';

const { MAX_PENDING_BYTES, object } = require('./worker-display/text');
const { createNormalizerState, normalizeClaudeRecord, normalizeCodexRecord, normalizeNonJsonLine } = require('./worker-display/normalize');
const { createRenderState, renderEntries } = require('./worker-display/render-ansi');

/** The worker CLI this session launched: Claude/Codex/dsh, or '' when it is not a worker launch. */
function workerAgentOf(session) {
  if (!session) return '';
  return session._workerAgent || session._launchEnvOverrides?.CTM_WORKER_AGENT || session.env?.CTM_WORKER_AGENT || '';
}

/** True when this session's PTY bytes are a worker CLI's JSON stream. */
function isWorkerDisplaySession(session) {
  if (!session) return false;
  // 'dsh' joins the list. A dsh worker has no PTY at all (it is an ACP child), so
  // this predicate never sees its bytes; naming it keeps the worker-agent vocabulary in ONE place
  // instead of leaving 'dsh' as a silently-unlisted worker CLI.
  return session.agentRole === 'worker' || ['claude', 'codex', 'dsh'].includes(workerAgentOf(session));
}

function createState(session) {
  return {
    generation: session._workerTurnCounter,
    pending: '',
    pendingBytes: 0,
    dropping: false,
    normalizer: createNormalizerState(),
    render: createRenderState({ cwd: session.cwd }),
  };
}

function lineEntries(state, session, line) {
  if (!line.trim()) return [];
  if (!line.trimStart().startsWith('{')) return normalizeNonJsonLine(state.normalizer, line);
  let record;
  try { record = JSON.parse(line); }
  catch { return [{ kind: 'notice', id: '', parentId: '', text: 'unreadable worker record' }]; }
  const agent = String(workerAgentOf(session) || session._workerProvider || '').toLowerCase();
  const normalize = agent.includes('codex') ? normalizeCodexRecord : normalizeClaudeRecord;
  return normalize(state.normalizer, object(record));
}

function getState(session) {
  let state = session._workerTerminalOutputState;
  if (!state || state.generation !== session._workerTurnCounter) {
    state = createState(session);
    session._workerTerminalOutputState = state;
  }
  return state;
}

function consume(session, data, eof) {
  const state = getState(session);
  let input = String(data == null ? '' : data);
  let output = '';
  // Entries from every record in this call render together so adjacent reads can merge (render.rs:336-379).
  const batch = [];
  const flush = () => {
    const text = batch.length ? renderEntries(state.render, batch.splice(0)) : '';
    if (text) output += `${text}\r\n`;
  };
  if (state.dropping) {
    const newline = input.indexOf('\n');
    if (newline < 0) return '';
    state.dropping = false;
    input = input.slice(newline + 1);
  }
  let cursor = 0;
  let partial = state.pending;
  state.pending = '';
  while (cursor < input.length) {
    const newline = input.indexOf('\n', cursor);
    const end = newline < 0 ? input.length : newline;
    const segment = input.slice(cursor, end);
    if (state.dropping) {
      if (newline < 0) break;
      state.dropping = false;
      partial = '';
      cursor = newline + 1;
      continue;
    }
    const line = partial + segment;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (lineBytes > MAX_PENDING_BYTES) {
      flush();
      output += '[oversized worker record discarded]\r\n';
      partial = '';
      state.dropping = newline < 0;
    } else if (newline >= 0) {
      batch.push(...lineEntries(state, session, line.replace(/\r$/, '')));
      partial = '';
    } else {
      partial = line;
    }
    if (newline < 0) break;
    cursor = newline + 1;
  }
  if (!state.dropping && cursor >= input.length && input.endsWith('\n')) partial = '';
  state.pending = partial;
  state.pendingBytes = Buffer.byteLength(partial, 'utf8');
  if (eof && state.pending) {
    if (state.pendingBytes > MAX_PENDING_BYTES) { flush(); output += '[oversized worker record discarded]\r\n'; }
    else batch.push(...lineEntries(state, session, state.pending));
    state.pending = '';
    state.pendingBytes = 0;
  }
  flush();
  return output.replace(/(?<!\r)\n/g, '\r\n');
}

function formatWorkerTerminalOutput(session, data) {
  if (!isWorkerDisplaySession(session)) return data;
  return consume(session, data, false);
}

function flushWorkerTerminalOutput(session) {
  if (!isWorkerDisplaySession(session)) return '';
  return consume(session, '', true);
}

module.exports = { formatWorkerTerminalOutput, flushWorkerTerminalOutput, isWorkerDisplaySession, workerAgentOf };
