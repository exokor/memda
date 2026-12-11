'use strict';
const S = require('../state');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



// The LIVE lane has no fs of its own; the test supplies the same directory sweep the
// worker entrypoint injects (its `listDir` is `fs.readdirSync(..., {withFileTypes})`).
function testListDir(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return []; // expected: directory absent
  }
  return entries.map((entry) => ({ name: entry.name, isFile: entry.isFile(), isDirectory: entry.isDirectory() }));
}

function makeDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  S.TMP_DIRS.push(dir);
  return dir;
}

function open(dbPath) {
  const store = S.openUsageLedger(dbPath);
  S.STORES.push(store);
  return store;
}

function serialize(records) {
  return records.map((record) => JSON.stringify(record)).join('\n') + '\n';
}

function writeLines(file, records) {
  fs.writeFileSync(file, serialize(records));
}

function appendLines(file, records) {
  fs.appendFileSync(file, serialize(records));
}

function claudeUser(uuid, text, ts) {
  return {
    type: 'user',
    uuid,
    timestamp: ts,
    message: { role: 'user', content: text },
  };
}

function claudeAssistant({ id, requestId, ts, model = 'claude-opus-4-6', stopReason = 'end_turn', output = 5, content = [] }) {
  return {
    type: 'assistant',
    requestId,
    timestamp: ts,
    message: {
      id,
      model,
      stop_reason: stopReason,
      usage: { input_tokens: 10, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      content,
    },
  };
}

function taskBlock(id) {
  return { type: 'tool_use', id, name: 'Task', input: {} };
}

function codexSessionMeta(payload) {
  return { type: 'session_meta', payload };
}

function codexRecord({ threadId, sessionId, responseId, rootTurnId, input = 100, cached = 50, output = 20 }) {
  return {
    type: 'token_usage_record',
    payload: {
      thread_id: threadId,
      session_id: sessionId,
      response_id: responseId,
      root_turn_id: rootTurnId,
      usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output },
    },
  };
}

// The ACTUAL human-prompt representation of a current rollout is
// `response_item/message` (role=user) with its explicit local turn in
// `internal_chat_message_metadata_passthrough.turn_id`; the composer
// `event_msg/user_message` form is absent from such a file. Synthetic text only.
function codexResponseItemRecord(text, { turnId, ts, id }) {
  return {
    type: 'response_item',
    timestamp: ts,
    payload: {
      type: 'message',
      id,
      role: 'user',
      content: [{ type: 'input_text', text }],
      internal_chat_message_metadata_passthrough: { turn_id: turnId, create_time: ts, content_item_kinds: ['input_text'] },
    },
  };
}

// A record that names BOTH its local turn and its root turn, as a current rollout does.
function codexTurnRecord({ threadId, sessionId, responseId, turnId, input = 10, cached = 0, output = 2 }) {
  return {
    type: 'token_usage_record',
    payload: {
      thread_id: threadId,
      session_id: sessionId,
      response_id: responseId,
      turn_id: turnId,
      root_turn_id: turnId,
      usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output },
    },
  };
}

function promptRows(store) {
  return store.db.prepare('SELECT session_id, prompt_id, native_turn_id, preview, text, ts FROM usage_prompts ORDER BY ts, prompt_id').all();
}

function countCalls(store) {
  return store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n;
}

function sumTokens(store) {
  return store.db.prepare('SELECT sum(input) AS input, sum(output) AS output FROM usage_calls').get();
}

function rollupRows(store) {
  return store.db
    .prepare('SELECT session_id, prompt_id, agent_id, model, calls, input, output FROM usage_rollup ORDER BY session_id, prompt_id, agent_id, model')
    .all();
}

function callRows(store) {
  return store.db
    .prepare('SELECT call_key, session_id, agent_id, prompt_id, input, output, output_final, basis FROM usage_calls ORDER BY call_key')
    .all();
}

function ingestAll(store, file, options) {
  const ingestor = S.createUsageIngestor({ store });
  let passes = 0;
  let last = null;
  do {
    last = ingestor.ingestFile(file, options);
    passes += 1;
  } while (!last.done && passes < 200);
  return { last, passes };
}



// =============================================================================================
// A transcript with no requestId, queued prompts, command boundaries and source provenance, end to
// end through the real scanner + store.
// =============================================================================================

// The measured shape: a Claude-format response with NO requestId (the measured cause of the
// GLM loss). The id is not `msg_`-prefixed either, which also pins the no-prefix admission rule.
function glmAssistant({ id, ts, output, stopReason = 'end_turn', model = 'glm-5-3', content = [] }) {
  return {
    type: 'assistant',
    timestamp: ts,
    message: {
      id,
      model,
      stop_reason: stopReason,
      content,
      usage: { input_tokens: 300, output_tokens: output, cache_read_input_tokens: 200, cache_creation_input_tokens: 0 },
    },
  };
}

// A prompt the human sent while the turn was running: an attachment row, never a `user` row.
function claudeQueuedAttachment({ uuid, sourceUuid, text, ts }) {
  return {
    type: 'attachment',
    uuid,
    timestamp: ts,
    sessionId: 'queued-session',
    attachment: { type: 'queued_command', commandMode: 'prompt', prompt: text, timestamp: ts, source_uuid: sourceUuid, origin: { kind: 'human' } },
  };
}

function claudeCommandEcho({ uuid, name, ts }) {
  return {
    type: 'user',
    uuid,
    timestamp: ts,
    message: { role: 'user', content: `<command-name>/${name}</command-name>\n<command-message>${name}</command-message>\n<command-args></command-args>` },
  };
}

function dumpTable(store, table, orderBy, where = '') {
  return store.db.prepare(`SELECT * FROM ${table} ${where} ORDER BY ${orderBy}`).all();
}

// ---------------------------------------------------------------------------------------------
// Through the REAL lane: Claude Code REWRITES a compacted transcript -- it drops
// every row before the last compact boundary and renames a new file over the path. The re-read
// then sees FEWER rows than the reading that wrote the stored facts.
// ---------------------------------------------------------------------------------------------

// The row the vendor writes at the last compact boundary.
function compactBoundary({ uuid, promptId, sessionId, ts, text = 'This session is being continued from a previous conversation that ran out of context.' }) {
  return {
    type: 'user', uuid, promptId, sessionId, isCompactSummary: true, isVisibleInTranscriptOnly: true,
    timestamp: ts, message: { role: 'user', content: text },
  };
}

function delegationResult(uuid, toolUseId, workerId, ts) {
  return {
    type: 'user', uuid, timestamp: ts,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content: JSON.stringify({ ctm_session_id: workerId, generation: 1, accepted: true }) }],
    },
  };
}

function factCounts(store) {
  const count = (table) => store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  return {
    calls: count('usage_calls'),
    prompts: count('usage_prompts'),
    spawns: count('usage_spawns'),
    delegations: count('usage_delegations'),
    attempts: count('usage_delegation_attempts'),
  };
}
exports.testListDir = testListDir;
exports.makeDir = makeDir;
exports.open = open;
exports.serialize = serialize;
exports.writeLines = writeLines;
exports.appendLines = appendLines;
exports.claudeUser = claudeUser;
exports.claudeAssistant = claudeAssistant;
exports.taskBlock = taskBlock;
exports.codexSessionMeta = codexSessionMeta;
exports.codexRecord = codexRecord;
exports.codexResponseItemRecord = codexResponseItemRecord;
exports.codexTurnRecord = codexTurnRecord;
exports.promptRows = promptRows;
exports.countCalls = countCalls;
exports.sumTokens = sumTokens;
exports.rollupRows = rollupRows;
exports.callRows = callRows;
exports.ingestAll = ingestAll;
exports.glmAssistant = glmAssistant;
exports.claudeQueuedAttachment = claudeQueuedAttachment;
exports.claudeCommandEcho = claudeCommandEcho;
exports.dumpTable = dumpTable;
exports.compactBoundary = compactBoundary;
exports.delegationResult = delegationResult;
exports.factCounts = factCounts;
