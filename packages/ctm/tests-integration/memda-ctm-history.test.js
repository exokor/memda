'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const transcriptSource = require('../lib/transcript-source');

const {
  applyMemdaToolEvent,
  buildMemdaLlmContextMessages,
  extractMemdaRuntimeDiagnostics,
  findPendingMemdaPermission,
  findPendingMemdaPermissionInFiles,
  mergeMemdaHistories,
  normalizeMemdaDisplayContent,
  readMemdaCtmHistory,
  PRIOR_ANSWER_HEADER,
} = require('../lib/memda-ctm-history');

function writeJsonl(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-llmctx-'));
  const filePath = path.join(dir, 'session.jsonl');
  fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  return { dir, filePath };
}

test('buildMemdaLlmContextMessages projects assistant tool_use + following user tool_result, in order', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', content: 'investigate the project', timestamp: '2026-04-29T01:00:00.000Z' },
    { type: 'tool_call', id: 'tu_1', tool: 'find', summary: 'Running find', args: { path: '.' } },
    { type: 'tool_result', id: 'tu_1', tool: 'find', result: 'found 3 files' },
    { type: 'assistant', content: 'I propose a 4-step plan', timestamp: '2026-04-29T01:00:01.000Z' },
  ]);
  try {
    const out = buildMemdaLlmContextMessages(filePath);
    assert.equal(out[0].role, 'user');
    assert.equal(out[0].content, 'investigate the project');
    // assistant turn with the tool_use, then a user turn with the matching tool_result
    const asstWithTool = out.find((m) => m.role === 'assistant' && Array.isArray(m.content)
      && m.content.some((b) => b.type === 'tool_use' && b.id === 'tu_1'));
    assert.ok(asstWithTool, 'assistant tool_use emitted');
    const userResult = out.find((m) => m.role === 'user' && Array.isArray(m.content)
      && m.content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'tu_1'));
    assert.ok(userResult, 'user tool_result emitted');
    assert.ok(out.indexOf(asstWithTool) < out.indexOf(userResult), 'tool_use precedes its tool_result');
    // the assistant's later text turn survives
    assert.ok(out.some((m) => m.role === 'assistant'
      && (m.content === 'I propose a 4-step plan'
        || (Array.isArray(m.content) && m.content.some((b) => b.type === 'text' && /4-step plan/.test(b.text))))));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildMemdaLlmContextMessages caps oversized tool_result content', () => {
  const big = 'X'.repeat(10000);
  const { dir, filePath } = writeJsonl([
    { type: 'user', content: 'go', timestamp: '2026-04-29T01:00:00.000Z' },
    { type: 'tool_call', id: 'tu_big', tool: 'run_shell', args: { command: 'cat huge' } },
    { type: 'tool_result', id: 'tu_big', tool: 'run_shell', result: big },
    { type: 'assistant', content: 'done', timestamp: '2026-04-29T01:00:01.000Z' },
  ]);
  try {
    const out = buildMemdaLlmContextMessages(filePath, { maxResultChars: 500 });
    const resBlock = out.flatMap((m) => Array.isArray(m.content) ? m.content : [])
      .find((b) => b.type === 'tool_result' && b.tool_use_id === 'tu_big');
    assert.ok(resBlock, 'tool_result present');
    assert.ok(resBlock.content.length < big.length, 'result capped');
    assert.match(resBlock.content, /chars truncated/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildMemdaLlmContextMessages returns last-N user turns and starts on a user message', () => {
  const rows = [];
  for (let i = 0; i < 6; i++) {
    rows.push({ type: 'user', content: `q${i}`, timestamp: `2026-04-29T01:0${i}:00.000Z` });
    rows.push({ type: 'assistant', content: `a${i}`, timestamp: `2026-04-29T01:0${i}:01.000Z` });
  }
  const { dir, filePath } = writeJsonl(rows);
  try {
    const out = buildMemdaLlmContextMessages(filePath, { maxTurns: 2 });
    assert.equal(out[0].role, 'user');
    const userTexts = out.filter((m) => m.role === 'user').map((m) => m.content);
    assert.deepEqual(userTexts, ['q4', 'q5'], 'only the last 2 user turns kept');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildMemdaLlmContextMessages folds an id-less tool entry into assistant text (no unpaired block)', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', content: 'go', timestamp: '2026-04-29T01:00:00.000Z' },
    // no id → cannot pair; must not emit a tool_use block
    { type: 'tool_call', tool: 'run_shell', summary: 'git status' },
    { type: 'tool_result', tool: 'run_shell', result: ' M app.js' },
    { type: 'assistant', content: 'changed app.js', timestamp: '2026-04-29T01:00:01.000Z' },
  ]);
  try {
    const out = buildMemdaLlmContextMessages(filePath);
    const anyToolUse = out.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use'));
    assert.equal(anyToolUse, false, 'no unpaired tool_use emitted for id-less calls');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildMemdaLlmContextMessages returns [] for a missing file', () => {
  assert.deepEqual(buildMemdaLlmContextMessages('/no/such/path.jsonl'), []);
});

test('readMemdaCtmHistory preserves root-edit provenance for branch validation', () => {
  const { dir, filePath } = writeJsonl([
    {
      type: 'user', content: 'Edited root prompt', timestamp: '2026-07-14T20:00:00.000Z',
      uuid: 'edited-root', branchEdit: true, forkedFromMessageId: 'original-root',
      branchId: 'branch-edited-root',
    },
    {
      type: 'assistant', content: 'Edited root answer', timestamp: '2026-07-14T20:00:01.000Z',
      uuid: 'edited-answer', parentUuid: 'edited-root',
    },
  ]);
  try {
    const history = readMemdaCtmHistory(filePath);
    assert.deepEqual(history[0].metadata, {
      branchEdit: true,
      forkedFromMessageId: 'original-root',
      branchId: 'branch-edited-root',
      // Every fold row is stamped with metadata.turnId at fold time;
      // this uncompacted call path (CTM_CONVERSATION_V2_HISTORY unset) returns the
      // raw fold, not the sanitized (Conv-view) shape -- see the regression
      // guard in tests/memda-session-view-truth-server.test.js for that contract.
      turnId: 'edited-root',
    });
    assert.equal(history[0].displayParentUuid, '');
    assert.equal(history[1].displayParentUuid, 'edited-root');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildMemdaLlmContextMessages treats a compaction part as a reset point (summary + post-compaction turns)', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', content: 'old turn one', timestamp: '2026-04-29T01:00:00.000Z', uuid: 'u1' },
    { type: 'assistant', content: 'old answer one', timestamp: '2026-04-29T01:00:01.000Z', uuid: 'a1' },
    { type: 'user', content: 'old turn two', timestamp: '2026-04-29T01:00:02.000Z', uuid: 'u2' },
    { type: 'assistant', content: 'old answer two', timestamp: '2026-04-29T01:00:03.000Z', uuid: 'a2' },
    {
      type: 'memda_part', partType: 'compaction', uuid: 'c1', timestamp: '2026-04-29T01:00:04.000Z',
      data: {
        summary: 'condensed earlier work',
        messages: [
          { role: 'user', content: '[Compaction] earlier context summarized below.' },
          { role: 'assistant', content: 'Compaction summary:\ncondensed earlier work' },
        ],
      },
    },
    { type: 'user', content: 'fresh turn after compaction', timestamp: '2026-04-29T01:00:05.000Z', uuid: 'u3' },
    { type: 'assistant', content: 'fresh answer', timestamp: '2026-04-29T01:00:06.000Z', uuid: 'a3' },
  ]);
  try {
    const out = buildMemdaLlmContextMessages(filePath);
    // Base (from the compaction part) + only the turns AFTER the marker.
    assert.equal(out.length, 4);
    assert.equal(out[0].role, 'user');
    assert.match(out[0].content, /Compaction/);
    assert.equal(out[1].role, 'assistant');
    assert.match(out[1].content, /condensed earlier work/);
    assert.equal(out[2].role, 'user');
    assert.equal(out[2].content, 'fresh turn after compaction');
    assert.equal(out[3].role, 'assistant');
    // Every assistant turn buildMemdaLlmContextMessages
    // projects is a prior run's final answer by construction (the live
    // prompt is appended separately by the caller) — PRIOR_ANSWER_HEADER
    // tags it accordingly.
    assert.equal(out[3].content, `${PRIOR_ANSWER_HEADER}fresh answer`);
    // The pre-compaction turns are gone.
    assert.ok(!out.some((m) => typeof m.content === 'string' && m.content.includes('old turn')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildMemdaLlmContextMessages returns the compaction base even when no conversation records remain', () => {
  // A freshly-compacted transcript may carry only the compaction part (the prior
  // turns live inside data.messages). The base must still be honored, not dropped.
  const { dir, filePath } = writeJsonl([
    { type: 'memda_part', partType: 'compaction', uuid: 'c1', data: { messages: [
      { role: 'user', content: '[Compaction] summarized.' },
      { role: 'assistant', content: 'Compaction summary:\nall prior work.' },
    ] } },
  ]);
  try {
    const out = buildMemdaLlmContextMessages(filePath);
    assert.equal(out.length, 2);
    assert.equal(out[0].role, 'user');
    assert.match(out[1].content, /all prior work/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildMemdaLlmContextMessages uses the LATEST compaction when several exist', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', content: 'turn one', uuid: 'u1' },
    { type: 'memda_part', partType: 'compaction', uuid: 'c1', data: { messages: [{ role: 'user', content: 'FIRST summary' }] } },
    { type: 'user', content: 'turn two', uuid: 'u2' },
    { type: 'memda_part', partType: 'compaction', uuid: 'c2', data: { messages: [{ role: 'user', content: 'SECOND summary' }] } },
    { type: 'user', content: 'turn three', uuid: 'u3' },
  ]);
  try {
    const out = buildMemdaLlmContextMessages(filePath);
    assert.equal(out[0].content, 'SECOND summary');
    assert.ok(!out.some((m) => m.content === 'FIRST summary'));
    assert.ok(out.some((m) => m.content === 'turn three'));
    assert.ok(!out.some((m) => m.content === 'turn two'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildMemdaLlmContextMessages parses compaction and history in one file read', () => {
  _clearMemdaHistoryCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-context-single-read-'));
  const file = path.join(dir, 'session.jsonl');
  const rows = [
    { type: 'user', uuid: 'u1', content: 'old prompt' },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', content: 'old answer' },
    {
      type: 'memda_part', partType: 'compaction', uuid: 'c1', parentUuid: 'a1',
      data: { messages: [{ role: 'user', content: 'compacted prompt' }] },
    },
    { type: 'user', uuid: 'u2', parentUuid: 'c1', content: 'new prompt' },
  ];
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const realRead = transcriptSource.readTranscriptBufferSync;
  let reads = 0;
  transcriptSource.readTranscriptBufferSync = function countedRead(filePath, ...args) {
    if (filePath === file) reads += 1;
    return realRead.call(transcriptSource, filePath, ...args);
  };
  try {
    const messages = buildMemdaLlmContextMessages(file);
    assert.ok(messages.some(message => String(message.content).includes('compacted prompt')));
    assert.equal(reads, 1);
  } finally {
    transcriptSource.readTranscriptBufferSync = realRead;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildMemdaLlmContextMessages ignores a metadata-only compaction part (no embedded messages)', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', content: 'keep me', uuid: 'u1' },
    { type: 'assistant', content: 'answer', uuid: 'a1' },
    { type: 'memda_part', partType: 'compaction', uuid: 'c1', data: { summary: 'auto-compaction metadata only', tail_start_id: 'x' } },
    { type: 'user', content: 'and me', uuid: 'u2' },
  ]);
  try {
    const out = buildMemdaLlmContextMessages(filePath);
    // No embedded messages -> fall back to the full conversation (defensive).
    assert.ok(out.some((m) => m.content === 'keep me'));
    assert.ok(out.some((m) => m.content === 'and me'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('applyMemdaToolEvent builds replayable tool cards', () => {
  const toolCalls = [];
  applyMemdaToolEvent(toolCalls, { type: 'tool_call', tool: 'run_shell', summary: 'Running: git status' });
  applyMemdaToolEvent(toolCalls, { type: 'tool_result', tool: 'run_shell', summary: 'Completed', result: '{"ok":true}' });
  assert.deepEqual(toolCalls, [{
    name: 'run_shell',
    summary: 'Completed',
    args: null,
    status: 'done',
    output: '{"ok":true}',
  }]);
});

test('applyMemdaToolEvent reflects the permission lifecycle on the tool card (awaiting -> running -> done)', () => {
  const toolCalls = [];
  applyMemdaToolEvent(toolCalls, { type: 'tool_call', id: 'c1', tool: 'run_shell', summary: 'Running run_shell' });
  assert.equal(toolCalls[0].status, 'working');
  // Blocked on approval → the SAME card flips to awaiting_permission (distinct).
  applyMemdaToolEvent(toolCalls, { type: 'permission_request', toolCallId: 'c1', tool: 'run_shell', permId: 'p1', command: 'terraform apply' });
  assert.equal(toolCalls[0].status, 'awaiting_permission');
  assert.equal(toolCalls[0].permId, 'p1');
  assert.equal(toolCalls[0].command, 'terraform apply');
  // Approved → back to working; the result then completes it.
  applyMemdaToolEvent(toolCalls, { type: 'permission_resolved', toolCallId: 'c1', decision: 'allow' });
  assert.equal(toolCalls[0].status, 'working');
  applyMemdaToolEvent(toolCalls, { type: 'tool_result', id: 'c1', summary: 'Completed run_shell', result: 'ok' });
  assert.equal(toolCalls[0].status, 'done');
});

test('applyMemdaToolEvent marks a denied permission as error on the card', () => {
  const toolCalls = [];
  applyMemdaToolEvent(toolCalls, { type: 'tool_call', id: 'c2', tool: 'run_shell', summary: 'Running run_shell' });
  applyMemdaToolEvent(toolCalls, { type: 'permission_request', toolCallId: 'c2', tool: 'run_shell', permId: 'p2' });
  applyMemdaToolEvent(toolCalls, { type: 'permission_resolved', toolCallId: 'c2', decision: 'deny' });
  assert.equal(toolCalls[0].status, 'error');
});

test('applyMemdaToolEvent records requested skill loads as visible activity', () => {
  const toolCalls = [];
  applyMemdaToolEvent(toolCalls, {
    type: 'skill_loaded',
    skill: 'example-mode',
    source: 'codex-user',
    prefix: '$',
    summary: 'Loaded skill: example-mode',
    input: { skill_name: 'example-mode', source: 'codex-user', prefix: '$', agent_type: 'codex' },
  });

  assert.deepEqual(toolCalls, [{
    name: 'skill_loaded',
    summary: 'Loaded skill: example-mode',
    args: { skill_name: 'example-mode', source: 'codex-user', prefix: '$', agent_type: 'codex' },
    status: 'done',
    output: '',
  }]);
});

test('applyMemdaToolEvent matches parallel tool results by id', () => {
  const toolCalls = [];
  applyMemdaToolEvent(toolCalls, { type: 'tool_call', id: 'call_a', tool: 'glob', summary: 'Finding files: **/*' });
  applyMemdaToolEvent(toolCalls, { type: 'tool_call', id: 'call_b', tool: 'run_shell', summary: 'Running: du -sh photos/*' });
  applyMemdaToolEvent(toolCalls, { type: 'tool_result', id: 'call_a', tool: 'glob', summary: 'Completed glob', result: '{"files":[]}' });

  assert.equal(toolCalls[0].status, 'done');
  assert.equal(toolCalls[0].output, '{"files":[]}');
  assert.equal(toolCalls[1].status, 'working');

  applyMemdaToolEvent(toolCalls, { type: 'tool_result', id: 'call_b', tool: 'run_shell', summary: 'Completed shell', result: '{"stdout":"12M"}' });
  assert.equal(toolCalls[1].status, 'done');
  assert.equal(toolCalls[1].output, '{"stdout":"12M"}');
});

test('applyMemdaToolEvent falls back to same pending tool for old blank-id transcripts', () => {
  const toolCalls = [];
  applyMemdaToolEvent(toolCalls, { type: 'tool_call', tool: 'glob', summary: 'Finding files: **/*' });
  applyMemdaToolEvent(toolCalls, { type: 'tool_call', tool: 'glob', summary: 'Finding files: **/*.md' });
  applyMemdaToolEvent(toolCalls, { type: 'tool_call', tool: 'run_shell', summary: 'Running: du -sh photos/*' });
  applyMemdaToolEvent(toolCalls, { type: 'tool_result', tool: 'glob', summary: 'Completed glob A', result: '{"files":["a"]}' });
  applyMemdaToolEvent(toolCalls, { type: 'tool_result', tool: 'glob', summary: 'Completed glob B', result: '{"files":["b"]}' });

  assert.equal(toolCalls[0].status, 'done');
  assert.equal(toolCalls[1].status, 'done');
  assert.equal(toolCalls[2].status, 'working');

  applyMemdaToolEvent(toolCalls, { type: 'tool_result', tool: 'run_shell', summary: 'Completed shell', result: '{"stdout":"12M"}' });
  assert.equal(toolCalls[2].status, 'done');
});

test('readMemdaCtmHistory attaches durable tool calls to assistant messages', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      { type: 'user', content: 'review local changes', timestamp: '2026-04-29T01:00:00.000Z' },
      { type: 'tool_call', tool: 'run_shell', summary: 'Running: git status --short' },
      { type: 'tool_result', tool: 'run_shell', summary: 'Completed', result: '{"stdout":" M app.js"}' },
      { type: 'assistant', content: 'Finding: app.js changed', model: 'test-model', latencyMs: 12, timestamp: '2026-04-29T01:00:01.000Z' },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const messages = readMemdaCtmHistory(filePath);
    const ledger = messages.find((m) => m.liveActivity);
    const assistant = messages.find((m) => m.role === 'assistant');
    assert.ok(ledger, 'completed tool activity is replayed as a durable ledger');
    assert.equal(ledger.toolCalls.length, 1);
    assert.equal(ledger.toolCalls[0].name, 'run_shell');
    assert.equal(assistant.toolCalls.length, 1);
    assert.equal(assistant.toolCalls[0].name, 'run_shell');
    assert.equal(assistant.toolCalls[0].output, '{"stdout":" M app.js"}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory projects a pending permission_request as an actionable card', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      { type: 'user', uuid: 'prompt-copy-dir', content: 'copy the dir', timestamp: '2026-04-29T01:00:00.000Z' },
      {
        type: 'memda_part',
        partType: 'permission_request',
        uuid: 'permission-copy-dir',
        timestamp: '2026-04-29T01:00:01.000Z',
        data: { permId: 'perm_abc', toolCallId: 'tool-copy-dir', permissionContextId: 'ctx-copy-dir', tool: 'run_shell', command: 'cp -R a b', input: { command: 'cp -R a b', args: ['--verbose'] }, reason: 'Requires approval', schemaVersion: 2, approvalOptions: ['allow_once', 'deny'], decisionId: 'decision-copy-dir', planHash: 'plan-copy-dir', parserRevision: 'tree-sitter-bash-v2', degraded: true, degradedReason: 'CTM unreachable' },
      },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const messages = readMemdaCtmHistory(filePath);
    const card = messages.find((m) => m.metadata && m.metadata.permission);
    assert.ok(card, 'should project a permission card message');
    assert.equal(card.metadata.permission.permId, 'perm_abc');
    assert.equal(card.metadata.permission.tool, 'run_shell');
    assert.equal(card.metadata.permission.command, 'cp -R a b');
    assert.deepEqual(card.metadata.permission.args, ['--verbose']);
    assert.equal(card.metadata.permission.status, 'pending');
    assert.equal(card.metadata.permission.turnId, 'prompt-copy-dir');
    assert.equal(card.metadata.permission.toolCallId, 'tool-copy-dir');
    assert.equal(card.metadata.permission.permissionContextId, 'ctx-copy-dir');
    assert.equal(card.metadata.permission.requestUuid, 'permission-copy-dir');
    assert.equal(card.metadata.permission.schemaVersion, 2);
    assert.deepEqual(card.metadata.permission.approvalOptions, ['allow_once', 'deny']);
    assert.equal(card.metadata.permission.decisionId, 'decision-copy-dir');
    assert.equal(card.metadata.permission.planHash, 'plan-copy-dir');
    assert.equal(card.metadata.permission.parserRevision, 'tree-sitter-bash-v2');
    assert.equal(card.metadata.permission.degraded, true);
    assert.equal(card.metadata.permission.degradedReason, 'CTM unreachable');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory preserves canonical intent actions when the legacy copy is empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const intent = {
      schemaVersion: 2,
      requestId: 'perm_intent_actions',
      permissionContextId: 'ctx-intent-actions',
      approvalOptions: ['allow_once', 'deny'],
    };
    const rows = [
      { type: 'user', uuid: 'prompt-intent-actions', content: 'run it', timestamp: '2026-08-10T01:00:00.000Z' },
      {
        type: 'memda_part',
        partType: 'permission_request',
        uuid: 'permission-intent-actions',
        timestamp: '2026-08-10T01:00:01.000Z',
        data: {
          schemaVersion: 2,
          permId: 'perm_intent_actions',
          toolCallId: 'tool-intent-actions',
          tool: 'run_shell',
          command: 'custom-command',
          approvalOptions: [],
          intent,
        },
      },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

    const messages = readMemdaCtmHistory(filePath);
    const permission = messages.find((message) => message.metadata?.permission)?.metadata.permission;
    assert.ok(permission);
    assert.deepEqual(permission.intent, intent);
    assert.deepEqual(permission.approvalOptions, ['allow_once', 'deny']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory marks a permission card resolved when answered', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      { type: 'user', content: 'copy the dir', timestamp: '2026-04-29T01:00:00.000Z' },
      {
        type: 'memda_part',
        partType: 'permission_request',
        timestamp: '2026-04-29T01:00:01.000Z',
        data: { permId: 'perm_xyz', tool: 'run_shell', command: 'cp -R a b', input: { command: 'cp -R a b' }, reason: 'Requires approval' },
      },
      {
        type: 'memda_part',
        partType: 'permission_resolved',
        timestamp: '2026-04-29T01:00:05.000Z',
        data: { permId: 'perm_xyz', tool: 'run_shell', decision: 'allow', source: 'user' },
      },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const messages = readMemdaCtmHistory(filePath);
    const cards = messages.filter((m) => m.metadata && m.metadata.permission);
    assert.equal(cards.length, 1, 'a resolved request stays a single card (not duplicated)');
    assert.equal(cards[0].metadata.permission.status, 'resolved');
    assert.equal(cards[0].metadata.permission.decision, 'allow');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory expires an unresolved permission when a newer turn starts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      { type: 'user', content: 'run the check', timestamp: '2026-04-29T01:00:00.000Z' },
      {
        type: 'memda_part',
        partType: 'permission_request',
        timestamp: '2026-04-29T01:00:01.000Z',
        data: { permId: 'perm_orphan', tool: 'run_shell', command: 'node check.js' },
      },
      {
        type: 'user',
        content: 'I answered the old request. Continue.',
        timestamp: '2026-04-29T03:00:00.000Z',
      },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

    const card = readMemdaCtmHistory(filePath)
      .find((message) => message.metadata && message.metadata.permission);
    assert.ok(card);
    assert.equal(card.metadata.permission.status, 'expired');
    assert.equal(card.metadata.permission.decision, '');
    assert.equal(card.metadata.permission.source, 'newer-turn');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('findPendingMemdaPermission returns unresolved Memda approval from durable JSONL tail', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-pending-permission-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      { type: 'user', content: 'copy assets', timestamp: '2026-04-29T01:00:00.000Z' },
      {
        type: 'memda_part',
        partType: 'lane_event',
        timestamp: '2026-04-29T01:00:01.000Z',
        data: {
          name: 'session.waiting',
          reason: 'Waiting for your approval',
          data: { toolCallId: 'toolu_1', name: 'run_shell', permId: 'perm_tail', waitingFor: 'permission' },
        },
      },
      {
        type: 'memda_part',
        partType: 'permission_request',
        timestamp: '2026-04-29T01:00:02.000Z',
        data: { permId: 'perm_tail', toolCallId: 'toolu_1', tool: 'run_shell', command: 'cp a b', reason: 'Rule: bash/cp -> ask' },
      },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const pending = findPendingMemdaPermission(filePath);
    assert.ok(pending, 'pending approval should be detected');
    assert.equal(pending.permId, 'perm_tail');
    assert.equal(pending.tool, 'run_shell');
    assert.equal(pending.command, 'cp a b');
    assert.equal(pending.waitingFor, 'permission');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('findPendingMemdaPermission clears durable approval after resolution or final output', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-resolved-permission-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      { type: 'user', content: 'copy assets', timestamp: '2026-04-29T01:00:00.000Z' },
      {
        type: 'memda_part',
        partType: 'permission_request',
        timestamp: '2026-04-29T01:00:01.000Z',
        data: { permId: 'perm_done', toolCallId: 'toolu_1', tool: 'run_shell', command: 'cp a b' },
      },
      {
        type: 'memda_part',
        partType: 'permission_resolved',
        timestamp: '2026-04-29T01:00:02.000Z',
        data: { permId: 'perm_done', toolCallId: 'toolu_1', tool: 'run_shell', decision: 'allow' },
      },
      { type: 'assistant', content: 'Copied.', timestamp: '2026-04-29T01:00:03.000Z' },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    assert.equal(findPendingMemdaPermission(filePath), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('findPendingMemdaPermissionInFiles keeps approval visible when restart writes a metadata stub', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-pending-files-'));
  const realPath = path.join(dir, 'project', 'memda-tab.jsonl');
  const stubPath = path.join(dir, 'memda-tab.jsonl');
  try {
    fs.mkdirSync(path.dirname(realPath), { recursive: true });
    fs.writeFileSync(realPath, [
      {
        type: 'memda_part',
        partType: 'permission_request',
        timestamp: '2026-04-29T01:00:01.000Z',
        data: { permId: 'perm_real', toolCallId: 'toolu_real', tool: 'run_shell', command: 'cp a b' },
      },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n');
    fs.writeFileSync(stubPath, JSON.stringify({
      type: 'session_meta',
      provider: 'memda',
      sessionId: 'tab',
      chatSessionId: 'memda-tab',
      timestamp: '2026-04-29T01:05:00.000Z',
    }) + '\n');

    const pending = findPendingMemdaPermissionInFiles([stubPath, realPath]);

    assert.ok(pending);
    assert.equal(pending.permId, 'perm_real');
    assert.equal(pending.command, 'cp a b');
    assert.equal(pending.transcriptPath, realPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory preserves user attachments for active-path replay', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-attachments-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      {
        type: 'user',
        content: 'Use [Image #1]',
        timestamp: '2026-05-24T01:00:00.000Z',
        attachments: [{
          type: 'image',
          label: '[Image #1]',
          filename: 'tree.png',
          path: '/tmp/tree.png',
          mediaType: 'image/png',
        }],
      },
      { type: 'assistant', content: 'I can see it.', timestamp: '2026-05-24T01:00:01.000Z' },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const messages = readMemdaCtmHistory(filePath);
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, 'user');
    assert.equal(messages[0].attachments.length, 1);
    assert.equal(messages[0].attachments[0].label, '[Image #1]');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory canonicalizes CTM-owned Memda turns for replay', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-canonical-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      {
        type: 'user',
        content: 'The forecast says rain, so refine the plan and update the summary above',
        timestamp: '2026-05-28T01:00:00.000Z',
      },
      {
        type: 'user',
        content: 'The forecast says rain, so refine the plan and update the summary above',
        timestamp: '2026-05-28T01:00:00.500Z',
      },
      {
        type: 'assistant',
        content: 'Updated summary: the forecast says rain and the plan should be refined. Keep it conversational rather than turn it into a coding task.',
        model: 'deepseek-v4-pro',
        timestamp: '2026-05-28T01:00:20.000Z',
      },
      {
        type: 'assistant',
        content: [
          'I did not make code changes, so I am not marking this coding task complete.',
          '',
          'Blocked reason: coding_task_finished_without_changes.',
          '',
          'Last agent output:',
          '',
          'Updated summary: **the forecast says rain** --- and the plan should be refined. Keep it conversational rather than turn it into a coding task.',
        ].join('\n'),
        model: 'deepseek-v4-pro',
        timestamp: '2026-05-28T01:00:21.000Z',
      },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const messages = readMemdaCtmHistory(filePath);
    assert.deepEqual(messages.map((message) => message.role), ['user', 'user', 'assistant']);
    assert.equal(messages[0].content, 'The forecast says rain, so refine the plan and update the summary above');
    assert.equal(messages[1].content, messages[0].content, 'equal source records remain distinct without an identity alias');
    assert.match(messages[2].content, /^Updated summary: the forecast says rain/);
    assert.doesNotMatch(messages.map((message) => message.content).join('\n'), /Blocked reason/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory replays current Memda transcript JSONL shape', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-current-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      {
        type: 'session_meta',
        provider: 'memda',
        version: 'memda-jsonl-v1',
        sessionId: 'session-1',
        chatSessionId: 'memda-session-1',
      },
      {
        type: 'user',
        provider: 'memda',
        message: { role: 'user', content: [{ type: 'text', text: 'Study the code base' }] },
        timestamp: '2026-05-02T05:00:00.000Z',
      },
      {
        type: 'memda_part',
        provider: 'memda',
        partType: 'skill_loaded',
        data: {
          skill: 'example-mode',
          input: { skill_name: 'example-mode', source: 'codex-user', prefix: '$', agent_type: 'codex' },
          summary: 'Loaded skill: example-mode',
          source: 'codex-user',
          prefix: '$',
          agentType: 'codex',
        },
        timestamp: '2026-05-02T05:00:00.500Z',
      },
      {
        type: 'memda_part',
        provider: 'memda',
        partType: 'tool_call',
        data: { name: 'run_shell', input: { command: 'git status --short' }, summary: 'Running: git status --short' },
        timestamp: '2026-05-02T05:00:01.000Z',
      },
      {
        type: 'memda_part',
        provider: 'memda',
        partType: 'tool_result',
        data: { name: 'run_shell', result: '{"stdout":""}', summary: 'Completed' },
        timestamp: '2026-05-02T05:00:02.000Z',
      },
      {
        type: 'assistant',
        provider: 'memda',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'This repo is a CTM and Memda workspace.' }],
          model: 'deepseek-v4-pro',
        },
        latencyMs: 1234,
        timestamp: '2026-05-02T05:00:03.000Z',
      },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

    const messages = readMemdaCtmHistory(filePath);

    assert.equal(messages[0].role, 'user');
    assert.equal(messages[0].content, 'Study the code base');
    const assistant = messages.find((m) => m.role === 'assistant');
    assert.equal(assistant.content, 'This repo is a CTM and Memda workspace.');
    assert.equal(assistant.model, 'deepseek-v4-pro');
    assert.equal(assistant.toolCalls.length, 2);
    assert.equal(assistant.toolCalls[0].name, 'skill_loaded');
    assert.equal(assistant.toolCalls[0].args.skill_name, 'example-mode');
    assert.ok(messages.find((m) => m.liveActivity), 'completed activity ledger is present');
    assert.equal(assistant.toolCalls[0].status, 'done');
    assert.equal(assistant.toolCalls[1].name, 'run_shell');
    assert.equal(assistant.toolCalls[1].args.command, 'git status --short');
    assert.equal(assistant.toolCalls[1].output, '{"stdout":""}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory exposes abnormal runtime events as system diagnostics', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-runtime-diagnostics-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      { type: 'user', content: 'delegate safely', timestamp: '2026-05-22T01:00:00.000Z' },
      {
        type: 'memda_part',
        partType: 'runtime_event',
        timestamp: '2026-05-22T01:00:01.000Z',
        data: {
          type: 'permission_denied',
          status: 'recorded',
          eventId: 'evt-deny',
          data: {
            tool: 'run_shell',
            reason: 'destructive command',
            permissionContextId: 'permctx_test',
          },
        },
      },
      { type: 'assistant', content: 'I will choose a safer route.', timestamp: '2026-05-22T01:00:02.000Z' },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

    const messages = readMemdaCtmHistory(filePath);

    assert.equal(messages.length, 3);
    assert.equal(messages[1].role, 'system');
    assert.equal(messages[1].content, 'Memda runtime: Permission denied for run_shell: destructive command.');
    assert.equal(messages[1].runtimeDiagnostic.permissionContextId, 'permctx_test');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unlisted shell denial history names the command and remediation', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', content: 'run it', timestamp: '2026-08-06T01:00:00.000Z' },
    {
      type: 'memda_part', partType: 'runtime_event', timestamp: '2026-08-06T01:00:01.000Z',
      data: {
        type: 'tool_failed', status: 'error', eventId: 'evt-shell-deny',
        data: {
          tool: 'run_shell', error: 'Not in allowlist: gws', code: 'MEMDA_SHELL_UNLISTED_DENIED',
          askReason: 'gws is not in the built-in allowlist', command_head: 'gws',
          approval_options: [{ action: 'allow_always_project', label: 'Always allow gws * in this project' }],
        },
      },
    },
  ]);
  try {
    const row = readMemdaCtmHistory(filePath).find((message) => message.runtimeDiagnostic);
    assert.ok(row);
    assert.match(row.content, /gws/);
    assert.match(row.content, /Pending tab|add a rule/i);
    assert.match(row.content, /not in the built-in allowlist/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory anchors parentless timestamp-less runtime diagnostics to the open turn', () => {
  const { dir, filePath } = writeJsonl([
    {
      type: 'user',
      uuid: 'prompt-anchor',
      content: 'delegate safely',
      timestamp: '2026-05-22T01:00:00.000Z',
    },
    {
      type: 'memda_part',
      uuid: 'runtime-row',
      partType: 'runtime_event',
      data: {
        type: 'permission_denied',
        status: 'recorded',
        eventId: 'evt-deny-no-edge',
        data: { tool: 'run_shell', reason: 'destructive command' },
      },
    },
  ]);
  try {
    const messages = readMemdaCtmHistory(filePath);
    const diagnostic = messages.find((message) => message.uuid === 'runtime-row');

    assert.ok(diagnostic);
    assert.equal(diagnostic.parentUuid, 'prompt-anchor');
    assert.equal(diagnostic.displayParentUuid, 'prompt-anchor');
    assert.equal(diagnostic.timestamp, '2026-05-22T01:00:00.000Z');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory preserves Memda provider errors after failed turns', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-error-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      {
        type: 'user',
        provider: 'memda',
        message: { role: 'user', content: [{ type: 'text', text: 'Describe to me: [Image #1]' }] },
        timestamp: '2026-05-23T18:24:53.088Z',
      },
      {
        type: 'memda_part',
        provider: 'memda',
        partType: 'thinking',
        timestamp: '2026-05-23T18:24:53.104Z',
        data: { turn: null },
      },
      {
        type: 'memda_part',
        provider: 'memda',
        partType: 'error',
        timestamp: '2026-05-23T18:24:56.088Z',
        data: {
          message: 'Attachments not supported on provider "moonshot". Switch to a configured Anthropic/OpenAI/Gemini provider for this turn.',
          providerError: null,
        },
      },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

    const messages = readMemdaCtmHistory(filePath);

    assert.equal(messages.length, 3);
    assert.equal(messages[0].role, 'user');
    assert.equal(messages[1].role, 'system');
    assert.equal(messages[1].liveActivity, true);
    assert.equal(messages[1].metadata.stopped, true);
    assert.equal(messages[1].metadata.stopReason, 'error');
    assert.equal(messages[1].toolCalls[0].name, 'think');
    assert.equal(messages[1].toolCalls[0].status, 'error');
    assert.equal(messages[2].role, 'system');
    assert.match(messages[2].content, /^\[Memda error\]/);
    assert.match(messages[2].content, /moonshot/);
    assert.equal(messages[2].runtimeDiagnostic.severity, 'error');
    assert.equal(messages[2].runtimeDiagnostic.eventType, 'error');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extractMemdaRuntimeDiagnostics summarizes prompt manifests and runtime events', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-runtime-summary-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      {
        type: 'memda_part',
        partType: 'prompt_manifest',
        timestamp: '2026-05-22T02:00:00.000Z',
        data: {
          promptManifestId: 'pm_1',
          stableSectionCount: 2,
          dynamicSectionCount: 1,
          tokenEstimate: 123,
          sections: [
            { id: 'system', kind: 'stable', source: 'system', cacheable: true, tokenEstimate: 80 },
            { id: 'task', kind: 'dynamic', source: 'user', cacheable: false, tokenEstimate: 43 },
          ],
        },
      },
      {
        type: 'memda_part',
        partType: 'runtime_event',
        timestamp: '2026-05-22T02:00:01.000Z',
        data: {
          type: 'prompt_built',
          status: 'recorded',
          eventId: 'evt-prompt',
          data: { stableSectionCount: 2, dynamicSectionCount: 1, tokenEstimate: 123 },
        },
      },
      {
        type: 'memda_part',
        partType: 'runtime_event',
        timestamp: '2026-05-22T02:00:02.000Z',
        data: {
          type: 'task_failed',
          status: 'recorded',
          eventId: 'evt-task',
          data: { taskId: 'task-1', agent: 'review', reason: 'tests failed' },
        },
      },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

    const diagnostics = extractMemdaRuntimeDiagnostics(filePath);

    assert.equal(diagnostics.promptManifest.promptManifestId, 'pm_1');
    assert.equal(diagnostics.promptManifest.sections.length, 2);
    assert.equal(diagnostics.eventCount, 2);
    assert.equal(diagnostics.errorCount, 1);
    assert.deepEqual(diagnostics.events.map((event) => event.eventType), ['prompt_built', 'task_failed']);
    assert.equal(diagnostics.events[0].summary, 'Prompt built: 2 stable, 1 dynamic, ~123 tokens.');
    assert.equal(diagnostics.events[1].severity, 'error');
    assert.equal(diagnostics.events[1].taskId, 'task-1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory replays Memda readiness retry activity', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-ready-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      { type: 'user', content: 'hello', timestamp: '2026-05-10T01:00:00.000Z' },
      {
        type: 'memda_part',
        partType: 'tool_call',
        data: {
          id: 'memda-ready-1',
          name: 'memda_service',
          input: { service: 'memda', retry_in_ms: 750 },
          summary: 'Waiting for Memda to become ready',
        },
      },
      {
        type: 'memda_part',
        partType: 'tool_result',
        data: {
          id: 'memda-ready-1',
          name: 'memda_service',
          result: '{"status":"ready","retries":1}',
          summary: 'Memda ready after 1 retry',
        },
      },
      { type: 'assistant', content: 'Ready now.', timestamp: '2026-05-10T01:00:02.000Z' },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

    const messages = readMemdaCtmHistory(filePath);

    const assistant = messages.find((m) => m.role === 'assistant');
    const ledger = messages.find((m) => m.liveActivity);
    assert.equal(ledger.toolCalls.length, 1);
    assert.equal(ledger.toolCalls[0].name, 'memda_service');
    assert.equal(assistant.toolCalls.length, 1);
    assert.equal(assistant.toolCalls[0].name, 'memda_service');
    assert.equal(assistant.toolCalls[0].status, 'done');
    assert.equal(assistant.toolCalls[0].summary, 'Memda ready after 1 retry');
    assert.equal(assistant.toolCalls[0].output, '{"status":"ready","retries":1}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory exposes open-turn Memda activity before final response', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-open-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      { type: 'user', content: 'improve the mobile Memda log', timestamp: '2026-05-23T20:00:00.000Z' },
      { type: 'memda_part', partType: 'thinking', data: {}, timestamp: '2026-05-23T20:00:01.000Z' },
      {
        type: 'memda_part',
        partType: 'tool_call',
        data: {
          id: 'call-1',
          name: 'run_shell',
          summary: 'Running: npm test -- mobile-pwa',
        },
        timestamp: '2026-05-23T20:00:02.000Z',
      },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

    const messages = readMemdaCtmHistory(filePath);

    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, 'user');
    assert.equal(messages[1].role, 'system');
    assert.equal(messages[1].liveActivity, true);
    assert.equal(messages[1].agentLabel, 'Memda');
    assert.match(messages[1].content, /Memda is working on this prompt/);
    assert.match(messages[1].content, /run_shell working: Running: npm test -- mobile-pwa/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory persists completed-turn activity as a durable ledger row', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', uuid: 'u1', content: 'inspect the session', timestamp: '2026-06-29T10:00:00.000Z' },
    { type: 'memda_part', partType: 'thinking', uuid: 't1', parentUuid: 'u1', data: {}, timestamp: '2026-06-29T10:00:01.000Z' },
    {
      type: 'memda_part',
      partType: 'tool_call',
      uuid: 'tc1',
      parentUuid: 't1',
      data: { id: 'call-1', name: 'run_shell', input: { command: 'git status --short' }, summary: 'Checking worktree' },
      timestamp: '2026-06-29T10:00:02.000Z',
    },
    {
      type: 'memda_part',
      partType: 'tool_result',
      uuid: 'tr1',
      parentUuid: 'tc1',
      data: { id: 'call-1', name: 'run_shell', result: 'clean' },
      timestamp: '2026-06-29T10:00:03.000Z',
    },
    { type: 'assistant', uuid: 'a1', parentUuid: 'tr1', content: 'The worktree is clean.', timestamp: '2026-06-29T10:00:04.000Z' },
  ]);
  try {
    const messages = readMemdaCtmHistory(filePath);
    assert.deepEqual(messages.map((m) => m.role), ['user', 'system', 'assistant']);
    const ledger = messages[1];
    assert.equal(ledger.liveActivity, true);
    assert.equal(ledger.metadata.completed, true);
    assert.equal(ledger.metadata.source, 'memda-completed-turn-activity');
    assert.match(ledger.content, /Memda activity log for this prompt/);
    assert.deepEqual(ledger.toolCalls.map((call) => call.name), ['think', 'run_shell']);
    assert.equal(ledger.toolCalls[0].status, 'done');
    assert.equal(ledger.toolCalls[1].status, 'done');
    assert.equal(ledger.toolCalls[1].output, 'clean');
    assert.equal(messages[2].metadata.activityLogged, true);
    assert.equal(messages[2].toolCalls[0].name, 'run_shell', 'assistant keeps tool calls for LLM context projection');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory keeps every provider attempt error on the turn activity ledger', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', uuid: 'u-attempt', content: 'finish the task', timestamp: '2026-07-30T10:00:00.000Z' },
    {
      type: 'memda_part',
      partType: 'provider_attempt_error',
      uuid: 'attempt-1',
      parentUuid: 'u-attempt',
      timestamp: '2026-07-30T10:00:10.000Z',
      data: {
        message: 'The provider did not finish before the 60 second deadline.',
        rawError: 'Provider request deadline exceeded after 60000ms',
        messageId: 'assistant-attempt-1',
        turnId: 'turn-1',
        providerError: {
          channel: 'provider_deadline',
          channelCode: 'MEMDA_REQUEST_DEADLINE',
          provider: 'anthropic',
          model: 'claude-opus',
        },
      },
    },
    {
      type: 'memda_part',
      partType: 'provider_attempt_error',
      uuid: 'attempt-2',
      parentUuid: 'u-attempt',
      timestamp: '2026-07-30T10:00:20.000Z',
      data: {
        message: 'Anthropic returned 529.',
        rawError: 'overloaded_error',
        messageId: 'assistant-attempt-2',
        turnId: 'turn-1',
        providerError: {
          channel: 'retryable_infra',
          status: 529,
          provider: 'anthropic',
          model: 'claude-opus',
        },
      },
    },
    {
      type: 'assistant',
      uuid: 'a-attempt',
      parentUuid: 'attempt-2',
      content: 'The retry completed.',
      timestamp: '2026-07-30T10:00:30.000Z',
    },
  ]);
  try {
    const messages = readMemdaCtmHistory(filePath);
    const activity = messages.find((message) => message.liveActivity);
    assert.ok(activity, 'an attempt-only activity ledger is rendered');
    assert.equal(activity.metadata.providerAttempts.length, 2);
    assert.equal(activity.metadata.providerAttempts[0].attempt, 1);
    assert.equal(activity.metadata.providerAttempts[0].providerError.channel, 'provider_deadline');
    assert.equal(activity.metadata.providerAttempts[1].attempt, 2);
    assert.equal(activity.metadata.providerAttempts[1].providerError.status, 529);
    assert.equal(messages.at(-1).content, 'The retry completed.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory projects request_validation_failed as one safe terminal ledger card', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', uuid: 'u-request-invariant', content: 'continue', timestamp: '2026-08-11T10:00:00.000Z' },
    {
      type: 'memda_part',
      partType: 'turn_terminal',
      uuid: 'terminal-request-invariant',
      parentUuid: 'u-request-invariant',
      timestamp: '2026-08-11T10:00:01.000Z',
      data: {
        status: 'failed',
        reason: 'request_validation_failed',
        source: 'provider',
        message: 'raw secret sk-should-not-render',
        note: 'debug note sk-should-not-render',
        unfinishedTodos: ['leaked todo sk-should-not-render'],
        providerError: {
          type: 'request_invariant',
          provider: 'anthropic',
          modelFamily: 'claude-4',
          userMessage: 'raw secret sk-should-not-render',
          rawMessage: 'Authorization: Bearer sk-should-not-render',
          requestValidation: {
            provider: 'anthropic',
            modelFamily: 'claude-4',
            channel: 'request_invariant',
            code: 'ANTHROPIC_EMPTY_THINKING',
            diagnosticId: 'diag-safe-123',
            repairAttempted: true,
            providerCalled: false,
            toolExecutionAllowed: false,
            secretPayload: 'sk-should-not-render',
          },
          providerCalled: false,
          toolExecutionAllowed: false,
        },
      },
    },
  ]);
  try {
    const messages = readMemdaCtmHistory(filePath);
    assert.deepEqual(messages.map((message) => message.role), ['user', 'system']);
    const card = messages[1];
    assert.equal(card.liveActivity, true);
    assert.equal(card.metadata.source, 'memda-stopped-turn-activity');
    assert.equal(card.metadata.terminal.reason, 'request_validation_failed');
    assert.equal(card.metadata.terminal.providerError.type, 'request_invariant');
    assert.deepEqual(card.metadata.terminal.providerError.requestValidation, {
      provider: 'anthropic',
      modelFamily: 'claude-4',
      code: 'ANTHROPIC_EMPTY_THINKING',
      diagnosticId: 'diag-safe-123',
      repairAttempted: true,
      providerCalled: false,
      toolExecutionAllowed: false,
    });
    assert.equal(JSON.stringify(card).includes('sk-should-not-render'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory coalesces compaction lifecycle parts by operationId into one compact boundary row', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', uuid: 'u-before-compact', content: 'make room', timestamp: '2026-08-11T11:00:00.000Z' },
    {
      type: 'memda_part',
      partType: 'compaction',
      uuid: 'compact-started',
      parentUuid: 'u-before-compact',
      timestamp: '2026-08-11T11:00:01.000Z',
      data: {
        status: 'started',
        operationId: 'compact-op-1',
        reason: 'token_pressure',
        trigger: 'token_pressure',
        source_generation: 3,
        tokens_before: 180000,
        compaction_mode: 'full_summarize',
      },
    },
    {
      type: 'memda_part',
      partType: 'compaction',
      uuid: 'compact-completed',
      parentUuid: 'compact-started',
      timestamp: '2026-08-11T11:00:05.000Z',
      data: {
        status: 'completed',
        operation_id: 'compact-op-1',
        reason: 'token_pressure',
        source_generation: 3,
        generation: 4,
        tokens_before: 180000,
        tokens_after: 72000,
        compaction_mode: 'full_summarize',
        summary: 'Earlier context summarized.',
        messages: [{ role: 'user', content: 'replacement' }],
      },
    },
  ]);
  try {
    const messages = readMemdaCtmHistory(filePath);
    const compactRows = messages.filter((message) => message.metadata?.kind === 'compact_boundary');
    assert.equal(compactRows.length, 1);
    assert.equal(compactRows[0].uuid, 'memda-compaction-compact-op-1');
    assert.equal(compactRows[0].metadata.status, 'completed');
    assert.equal(compactRows[0].metadata.operationId, 'compact-op-1');
    assert.equal(compactRows[0].metadata.trigger, 'token_pressure');
    assert.equal(compactRows[0].metadata.mode, 'full_summarize');
    assert.equal(compactRows[0].metadata.sourceGeneration, 3);
    assert.equal(compactRows[0].metadata.generation, 4);
    assert.equal(compactRows[0].metadata.preTokens, 180000);
    assert.equal(compactRows[0].metadata.postTokens, 72000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory preserves cancelled Memda text parts as latest assistant output', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-cancelled-text-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      { type: 'user', content: 'build the landing page', timestamp: '2026-05-31T06:35:46.000Z' },
      {
        type: 'memda_part',
        partType: 'text',
        timestamp: '2026-05-31T07:53:24.000Z',
        data: { text: '`rm` is blocked but `mv` worked — the old asset was moved aside. Now let me generate a logo.' },
      },
      {
        type: 'memda_part',
        partType: 'tool_call',
        timestamp: '2026-05-31T07:53:24.000Z',
        data: {
          id: 'tool-1',
          name: 'run_shell',
          input: { command: 'sips -s format png -z 64 64 images/logo.png --out images/favicon.png' },
          summary: 'Running run_shell',
        },
      },
      { type: 'memda_part', partType: 'cancelled', timestamp: '2026-05-31T15:13:30.000Z', data: {} },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

    const messages = readMemdaCtmHistory(filePath);

    assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'system']);
    assert.match(messages[1].content, /moved aside/);
    assert.equal(messages[1].timestamp, '2026-05-31T07:53:24.000Z');
    assert.equal(messages[1].metadata.source, 'memda-text-part');
    assert.equal(messages[1].metadata.boundary, 'step');
    assert.equal(messages[2].liveActivity, true);
    assert.equal(messages[2].metadata.stopped, true);
    assert.equal(messages[2].toolCalls[0].name, 'run_shell');
    assert.equal(messages[2].toolCalls[0].status, 'stopped');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory keeps a narration prefix that is not an exact final-answer duplicate', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-final-text-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      { type: 'user', content: 'continue', timestamp: '2026-05-31T02:20:19.783Z' },
      {
        type: 'memda_part',
        partType: 'text',
        timestamp: '2026-05-31T02:24:59.927Z',
        data: { text: 'I will start by reading the project context and then implement the changes.' },
      },
      {
        type: 'assistant',
        timestamp: '2026-05-31T02:25:19.874Z',
        content: 'I will start by reading the project context and then implement the changes. The copy is ready.',
      },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

    const messages = readMemdaCtmHistory(filePath);

    assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'assistant']);
    assert.equal(messages[1].content, 'I will start by reading the project context and then implement the changes.');
    assert.equal(messages[1].metadata.partial, true);
    assert.equal(messages[2].content, 'I will start by reading the project context and then implement the changes. The copy is ready.');
    assert.equal(messages[2].metadata, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeMemdaDisplayContent removes control markup and visible separator rails', () => {
  const dirty = [
    'Design doc saved. Now let me inventory all images.',
    '',
    '---',
    '',
    '< | | DSML | | tool_calls>',
    '< | | DSML | | invoke name="run_shell">',
    '< | | DSML | | parameter name="command" string="true">python3 << "PYEOF"',
    '# Inventory all photos after HEIC conversion',
    'print("should-not-render")',
    'PYEOF</ | | DSML | | parameter>',
    '</ | | DSML | | invoke>',
    '</ | | DSML | | tool_calls>',
    '',
    '```md',
    '---',
    '```',
    '',
    'Implementation summary.',
  ].join('\n');

  const clean = normalizeMemdaDisplayContent(dirty);

  assert.equal(clean, [
    'Design doc saved. Now let me inventory all images.',
    '',
    '```md',
    '---',
    '```',
    '',
    'Implementation summary.',
  ].join('\n'));
  assert.equal(clean.includes('DSML'), false);
  assert.equal(clean.includes('should-not-render'), false);
});

test('readMemdaCtmHistory normalizes dirty Memda transcript text for replay', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-dirty-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      { type: 'user', content: '$example-mode run UX improvement', timestamp: '2026-05-17T01:00:00.000Z' },
      {
        type: 'assistant',
        content: [
          '[战果] Read the source files.',
          '',
          '---',
          '',
          '## Implementing Fixes Now',
          '',
          '<｜｜DSML｜｜tool_calls>',
          '<｜｜DSML｜｜invoke name="run_shell">',
          '<｜｜DSML｜｜parameter name="command" string="true">echo should-not-render</｜｜DSML｜｜parameter>',
          '</｜｜DSML｜｜invoke>',
          '</｜｜DSML｜｜tool_calls>',
          '',
          'Done.',
        ].join('\n'),
        toolCalls: [{ name: 'run_shell', status: 'done', output: 'ok' }],
        timestamp: '2026-05-17T01:00:01.000Z',
      },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

    const messages = readMemdaCtmHistory(filePath);

    const assistant = messages.find((m) => m.role === 'assistant');
    assert.equal(assistant.content.includes('---'), false);
    assert.equal(assistant.content.includes('DSML'), false);
    assert.equal(assistant.content.includes('should-not-render'), false);
    assert.equal(assistant.content, '[战果] Read the source files.\n\n## Implementing Fixes Now\n\nDone.');
    assert.equal(assistant.toolCalls.length, 1);
    assert.equal(assistant.toolCalls[0].name, 'run_shell');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory preserves cancelled activity before the next turn', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-cancelled-'));
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const rows = [
      { type: 'user', content: 'first prompt', timestamp: '2026-05-17T02:00:00.000Z' },
      {
        type: 'memda_part',
        partType: 'skill_loaded',
        data: {
          skill: 'example-mode',
          input: { skill_name: 'example-mode', source: 'codex-user', prefix: '$', agent_type: 'codex' },
          summary: 'Loaded skill: example-mode',
        },
      },
      { type: 'memda_part', partType: 'cancelled', data: {} },
      { type: 'user', content: 'second prompt', timestamp: '2026-05-17T02:01:00.000Z' },
      { type: 'assistant', content: 'Second prompt complete.', timestamp: '2026-05-17T02:01:01.000Z' },
    ];
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

    const messages = readMemdaCtmHistory(filePath);

    assert.deepEqual(messages.map((m) => m.role), ['user', 'system', 'user', 'assistant']);
    const activity = messages[1];
    assert.equal(activity.liveActivity, true);
    assert.equal(activity.metadata.stopped, true);
    assert.equal(activity.metadata.stopReason, 'cancelled');
    assert.equal(activity.toolCalls.length, 1);
    assert.equal(activity.toolCalls[0].name, 'skill_loaded');
    assert.equal(activity.toolCalls[0].summary, 'Loaded skill: example-mode');
    assert.equal(messages[3].content, 'Second prompt complete.');
    assert.equal(messages[3].toolCalls.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeMemdaHistories keeps brain-only turns and enriches duplicates from CTM JSONL', () => {
  const brainHistory = [
    { role: 'user', content: 'first prompt', created_at: '2026-05-02 05:12:24' },
    { role: 'assistant', content: 'first answer', created_at: '2026-05-02 05:12:27' },
    { role: 'user', content: 'second prompt', created_at: '2026-05-03 20:52:55', uuid: 'second-user' },
    { role: 'assistant', content: 'second answer', model: 'brain-model', created_at: '2026-05-03 20:53:32', uuid: 'second-answer' },
  ];
  const ctmHistory = [
    { role: 'user', content: 'second prompt', timestamp: '2026-05-03T20:52:55.100Z', uuid: 'second-user' },
    {
      role: 'assistant',
      content: 'second answer',
      model: 'ctm-model',
      timestamp: '2026-05-03T20:53:32.100Z',
      uuid: 'second-answer',
      toolCalls: [{ name: 'read_file', status: 'done', output: 'ok' }],
    },
  ];

  const merged = mergeMemdaHistories(brainHistory, ctmHistory);

  assert.equal(merged.length, 4);
  assert.deepEqual(merged.map(m => m.content), [
    'first prompt',
    'first answer',
    'second prompt',
    'second answer',
  ]);
  assert.equal(merged[3].model, 'ctm-model');
  assert.equal(merged[3].toolCalls.length, 1);
  assert.equal(merged[3].created_at, '2026-05-03 20:53:32');
});

test('mergeMemdaHistories does not collapse repeated prompts without durable identity', () => {
  const merged = mergeMemdaHistories([
    { role: 'user', content: 'retry this', created_at: '2026-05-02 05:00:00' },
    { role: 'user', content: 'retry this', created_at: '2026-05-02 05:10:00' },
  ]);

  assert.equal(merged.length, 2);
});

test('mergeMemdaHistories is lossless within one source for close repeated prompts', () => {
  const source = [
    { role: 'user', content: '/compact', timestamp: '2026-07-12T01:00:00.000Z', uuid: 'compact-old' },
    { role: 'assistant', content: 'Nothing to compact yet.', timestamp: '2026-07-12T01:00:01.000Z', uuid: 'answer-old' },
    { role: 'user', content: '/compact', timestamp: '2026-07-12T01:00:02.000Z', uuid: 'compact-new' },
  ];

  const merged = mergeMemdaHistories(source);

  assert.deepEqual(merged.map((message) => message.uuid), ['compact-old', 'answer-old', 'compact-new']);
});

test('mergeMemdaHistories keeps timestamp-less provider records after chronological conversation rows', () => {
  const merged = mergeMemdaHistories([
    { role: 'system', content: 'context snapshot', uuid: 'snapshot' },
    { role: 'user', content: 'prompt', timestamp: '2026-07-12T01:00:00.000Z', uuid: 'prompt' },
    { role: 'assistant', content: 'answer', timestamp: '2026-07-12T01:00:01.000Z', uuid: 'answer' },
  ]);

  assert.deepEqual(merged.map((message) => message.uuid), ['prompt', 'answer', 'snapshot']);
});

test('67-row regression shape preserves all 11 prompts and both compact identities', () => {
  const source = [];
  let parent = '';
  let ordinal = 0;
  const timestamp = () => new Date(Date.parse('2026-07-12T01:00:00.000Z') + ordinal++ * 1000).toISOString();
  for (let turn = 0; turn < 11; turn++) {
    const userUuid = `regression-user-${turn}`;
    source.push({
      role: 'user',
      content: turn === 4 || turn === 5 ? '/compact' : `prompt-${turn}`,
      timestamp: timestamp(),
      uuid: userUuid,
      displayParentUuid: parent,
    });
    parent = userUuid;
    for (let event = 0; event < 5; event++) {
      const uuid = `regression-event-${turn}-${event}`;
      source.push({
        role: event === 4 ? 'assistant' : 'system',
        content: `event-${turn}-${event}`,
        timestamp: timestamp(),
        uuid,
        displayParentUuid: parent,
      });
      parent = uuid;
    }
  }
  source.push({
    role: 'assistant', content: 'final event', timestamp: '2026-07-12T01:02:00.000Z',
    uuid: 'regression-final', displayParentUuid: parent,
  });

  const merged = mergeMemdaHistories(source, []);
  assert.equal(merged.length, 67);
  assert.equal(merged.filter((message) => message.role === 'user').length, 11);
  assert.deepEqual(
    merged.filter((message) => message.role === 'user' && message.content === '/compact').map((message) => message.uuid),
    ['regression-user-4', 'regression-user-5'],
  );
});

test('mergeMemdaHistories never content-deduplicates records inside one source', () => {
  const source = [
    { role: 'system', content: 'Memda ready', timestamp: '2026-07-12T01:00:00.000Z' },
    { role: 'system', content: 'Memda ready', timestamp: '2026-07-12T01:00:01.000Z' },
  ];

  assert.equal(mergeMemdaHistories(source).length, 2);
});

test('mergeMemdaHistories never content-deduplicates UUID-less records across sources', () => {
  const jsonl = [{ role: 'user', content: 'same legacy prompt', timestamp: '2026-07-12T01:00:00.000Z' }];
  const brain = [{ role: 'user', content: 'same legacy prompt', timestamp: '2026-07-12T01:00:00.100Z' }];

  assert.equal(mergeMemdaHistories(jsonl, brain).length, 2);
});

test('mergeMemdaHistories only aliases durable identities across sources', () => {
  const jsonl = [
    { role: 'user', content: 'same prompt', timestamp: '2026-07-12T01:00:00.000Z', uuid: 'jsonl-u1' },
  ];
  const distinctBrain = [
    { role: 'user', content: 'same prompt', timestamp: '2026-07-12T01:00:00.100Z', uuid: 'brain-u2' },
  ];
  const matchingBrain = [
    { role: 'user', content: 'same prompt', created_at: '2026-07-12 01:00:00', uuid: 'jsonl-u1', model: 'brain' },
  ];

  assert.equal(mergeMemdaHistories(jsonl, distinctBrain).length, 2);
  const aliased = mergeMemdaHistories(jsonl, matchingBrain);
  assert.equal(aliased.length, 1);
  assert.equal(aliased[0].uuid, 'jsonl-u1');
});

test('mergeMemdaHistories canonicalizes provider messageId before aliasing', () => {
  const timestamp = '2026-07-12T09:00:00.000Z';
  const left = [{ role: 'user', content: 'same event', timestamp, messageId: 'provider-message-1' }];
  const right = [{ role: 'user', content: 'same event', timestamp, message_uuid: 'provider-message-1' }];
  const merged = mergeMemdaHistories(left, right);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].uuid, 'provider-message-1');
});

test('mergeMemdaHistories rejects conflicting payloads for the same durable identity', () => {
  assert.throws(() => mergeMemdaHistories(
    [{ role: 'user', content: 'original', timestamp: 1, uuid: 'u-conflict', displayParentUuid: 'a1' }],
    [{ role: 'user', content: 'changed', timestamp: 1, uuid: 'u-conflict', displayParentUuid: 'a2' }],
  ), (error) => error && error.code === 'MEMDA_HISTORY_IDENTITY_CONFLICT');
});

test('applyMemdaToolEvent merges a bare streaming tool_call into the named call with the same id', () => {
  // Memda's streaming emits an early bare tool_call (id only, no name/args)
  // when the provider opens a tool_use block, then the full named call when it
  // executes. Both must land as ONE entry, not a phantom generic "tool" row.
  const toolCalls = [];
  applyMemdaToolEvent(toolCalls, { type: 'tool_call', id: 'toolu_01' });
  applyMemdaToolEvent(toolCalls, {
    type: 'tool_call',
    id: 'toolu_01',
    tool: 'run_shell',
    summary: 'Running: git status',
    args: { command: 'git status' },
  });
  applyMemdaToolEvent(toolCalls, { type: 'tool_result', id: 'toolu_01', tool: 'run_shell', summary: 'Completed run_shell', result: '{"ok":true}' });

  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].name, 'run_shell');
  assert.equal(toolCalls[0].status, 'done');
  assert.deepEqual(toolCalls[0].args, { command: 'git status' });
});

test('applyMemdaToolEvent still appends distinct calls without ids', () => {
  const toolCalls = [];
  applyMemdaToolEvent(toolCalls, { type: 'tool_call', tool: 'glob', summary: 'A' });
  applyMemdaToolEvent(toolCalls, { type: 'tool_call', tool: 'glob', summary: 'B' });
  assert.equal(toolCalls.length, 2);
});

test('readMemdaCtmHistory dedupes double-recorded persisted toolCalls by id', () => {
  // Rows persisted while the bare+named double-recording bug was live carry
  // pairs like {name:'tool',status:'working',id:X} + {name:'run_shell',...,id:X}.
  // Replay must collapse each pair to the real call.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-hist-'));
  const file = path.join(dir, 'session.jsonl');
  const rows = [
    { type: 'user', timestamp: '2026-06-11T18:47:56.000Z', message: { content: [{ type: 'text', text: 'do the thing' }] } },
    {
      type: 'assistant',
      timestamp: '2026-06-11T18:50:23.000Z',
      message: { content: [{ type: 'text', text: 'done' }] },
      toolCalls: [
        { name: 'tool', summary: '', args: null, status: 'working', output: '', id: 'toolu_a' },
        { name: 'tool', summary: '', args: null, status: 'working', output: '', id: 'toolu_b' },
        { name: 'run_shell', summary: 'Completed run_shell', args: { command: 'ls' }, status: 'done', output: 'ok', id: 'toolu_a' },
        { name: 'list_directory', summary: 'Completed list_directory', args: { directory: '/tmp' }, status: 'done', output: 'ok', id: 'toolu_b' },
        { name: 'glob', summary: 'no id legacy', args: null, status: 'done', output: '' },
      ],
    },
  ];
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');

  const history = readMemdaCtmHistory(file);
  const assistant = history.find(m => m.role === 'assistant');
  assert.ok(assistant);
  assert.equal(assistant.toolCalls.length, 3);
  assert.deepEqual(assistant.toolCalls.map(t => t.name), ['run_shell', 'list_directory', 'glob']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readMemdaCtmHistory keeps an identical prompt re-sent after a completed turn', () => {
  // A user re-sending the same text after the previous attempt replied (e.g.
  // a provider error reply, then retry on VPN) is a REAL second turn — the
  // 10-minute self-dedupe must not eat it.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-hist-'));
  const file = path.join(dir, 'session.jsonl');
  const rows = [
    { type: 'user', timestamp: '2026-06-11T18:44:03.000Z', message: { content: [{ type: 'text', text: 'fix the alignment' }] } },
    { type: 'assistant', timestamp: '2026-06-11T18:44:50.000Z', message: { content: [{ type: 'text', text: 'could not reach the provider endpoint' }] } },
    { type: 'user', timestamp: '2026-06-11T18:47:56.000Z', message: { content: [{ type: 'text', text: 'fix the alignment' }] } },
    { type: 'assistant', timestamp: '2026-06-11T18:50:23.000Z', message: { content: [{ type: 'text', text: 'done, files updated' }] } },
  ];
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');

  const history = readMemdaCtmHistory(file);
  const users = history.filter(m => m.role === 'user');
  assert.equal(users.length, 2, `expected both user prompts, got: ${JSON.stringify(history.map(m => [m.role, m.content]))}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readMemdaCtmHistory preserves back-to-back equal user rows without a durable alias', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-hist-'));
  const file = path.join(dir, 'session.jsonl');
  const rows = [
    { type: 'user', timestamp: '2026-06-11T18:44:03.000Z', message: { content: [{ type: 'text', text: 'fix the alignment' }] } },
    { type: 'user', timestamp: '2026-06-11T18:44:25.000Z', message: { content: [{ type: 'text', text: 'fix the alignment' }] } },
    { type: 'assistant', timestamp: '2026-06-11T18:45:00.000Z', message: { content: [{ type: 'text', text: 'on it' }] } },
  ];
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');

  const history = readMemdaCtmHistory(file);
  assert.equal(history.filter(m => m.role === 'user').length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readMemdaCtmHistory collapses a system error row echoed by the assistant error reply', () => {
  // A failed turn records twice: CTM appends a system '[Memda error] ...'
  // boundary part, then the retry returns the SAME classified error as a
  // normal assistant reply. One failure, one bubble — keep the richer
  // assistant copy.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-hist-'));
  const file = path.join(dir, 'session.jsonl');
  const errText = 'Anthropic (claude-opus-4-8): Memda could not reach the provider endpoint. Check connectivity (VPN if the endpoint is internal), the base URL, or local provider status, then retry.';
  const rows = [
    { type: 'user', timestamp: '2026-06-11T18:44:03.000Z', message: { content: [{ type: 'text', text: 'fix the alignment' }] } },
    { type: 'memda_part', partType: 'error', timestamp: '2026-06-11T18:44:49.266Z', data: { message: errText } },
    { type: 'assistant', timestamp: '2026-06-11T18:44:50.175Z', latencyMs: 45063, message: { content: [{ type: 'text', text: errText }] } },
  ];
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');

  const history = readMemdaCtmHistory(file);
  const failureRows = history.filter(m => String(m.content || '').includes('could not reach the provider endpoint'));
  assert.equal(failureRows.length, 1, JSON.stringify(history.map(m => [m.role, String(m.content).slice(0, 40)])));
  assert.equal(failureRows[0].role, 'assistant');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readMemdaCtmHistory keeps a system error distinct from an unrelated assistant reply', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-hist-'));
  const file = path.join(dir, 'session.jsonl');
  const rows = [
    { type: 'user', timestamp: '2026-06-11T18:44:03.000Z', message: { content: [{ type: 'text', text: 'fix the alignment' }] } },
    { type: 'memda_part', partType: 'error', timestamp: '2026-06-11T18:44:49.000Z', data: { message: 'transient socket reset' } },
    { type: 'assistant', timestamp: '2026-06-11T18:44:55.000Z', message: { content: [{ type: 'text', text: 'Recovered after a retry; the alignment fix is applied.' }] } },
  ];
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');

  const history = readMemdaCtmHistory(file);
  assert.equal(history.filter(m => m.role === 'system').length, 1);
  assert.equal(history.filter(m => m.role === 'assistant').length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- readMemdaCtmHistory whole-file parse memoization ------------------------
// Large Memda transcripts (~100MB) cost ~0.5s+ to readFileSync + per-line
// JSON.parse + project on the MAIN event loop. Before canonical row serving,
// Memda history requests fell through to this parse on EVERY request, saturating the
// loop after a restart (the "Rehydrating session history" spinner that never
// resolved). The parse is now memoized by (path, size, mtime).
const { _clearMemdaHistoryCache } = require('../lib/memda-ctm-history');

function writeBigMemdaJsonl(extraRows = [], padBytes = 5 * 1024 * 1024) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-histcache-'));
  const filePath = path.join(dir, 'session.jsonl');
  const rows = [
    { type: 'user', content: 'hello ' + 'x'.repeat(padBytes), timestamp: '2026-06-15T01:00:00.000Z', uuid: 'u1' },
    { type: 'assistant', content: 'hi there', model: 'test-model', timestamp: '2026-06-15T01:00:01.000Z', uuid: 'a1', parentUuid: 'u1' },
    ...extraRows,
  ];
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return { dir, filePath };
}

test('readMemdaCtmHistory memoizes a large file — the second call reads the file ZERO times', () => {
  _clearMemdaHistoryCache();
  const { dir, filePath } = writeBigMemdaJsonl();
  const realRead = transcriptSource.readTranscriptBufferSync;
  let reads = 0;
  transcriptSource.readTranscriptBufferSync = function (p, ...rest) { if (p === filePath) reads += 1; return realRead.call(transcriptSource, p, ...rest); };
  try {
    const first = readMemdaCtmHistory(filePath);
    const second = readMemdaCtmHistory(filePath);
    assert.ok(first.length >= 2, 'parsed the conversation');
    assert.deepEqual(second, first, 'cache hit returns identical data');
    assert.equal(reads, 1, 'the file was read+parsed exactly once; the second call served from the memo');
  } finally {
    transcriptSource.readTranscriptBufferSync = realRead;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory cache invalidates when the file grows (size changes)', () => {
  _clearMemdaHistoryCache();
  const { dir, filePath } = writeBigMemdaJsonl();
  const before = readMemdaCtmHistory(filePath);
  const beforeUsers = before.filter((m) => m.role === 'user').length;

  // Append a new user turn → size changes → cache must re-parse.
  fs.appendFileSync(filePath, JSON.stringify({ type: 'user', content: 'go ahead.', timestamp: '2026-06-15T02:00:00.000Z', uuid: 'u2' }) + '\n');
  const after = readMemdaCtmHistory(filePath);
  assert.equal(after.filter((m) => m.role === 'user').length, beforeUsers + 1, 'new turn is visible after the file grew');
  assert.ok(after.some((m) => m.role === 'user' && /go ahead\./.test(m.content || '')), 'the appended message is present');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readMemdaCtmHistory does NOT cache small files (re-parses every call)', () => {
  _clearMemdaHistoryCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-histcache-sm-'));
  const filePath = path.join(dir, 'session.jsonl');
  const rows = [
    { type: 'user', content: 'small one', timestamp: '2026-06-15T01:00:00.000Z', uuid: 'u1' },
    { type: 'assistant', content: 'reply', model: 'test-model', timestamp: '2026-06-15T01:00:01.000Z', uuid: 'a1', parentUuid: 'u1' },
  ];
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const first = readMemdaCtmHistory(filePath);
  const st = fs.statSync(filePath);

  // Same-size, same-mtime tamper: a SMALL file is below the cache floor, so it
  // must re-read from disk and reflect the tampered bytes.
  const raw = fs.readFileSync(filePath, 'utf8');
  const tampered = raw.replace('small one', 'SMALL_TWO'); // same length
  assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(raw));
  fs.writeFileSync(filePath, tampered);
  fs.utimesSync(filePath, st.atime, st.mtime);
  const second = readMemdaCtmHistory(filePath);
  assert.ok(second.some((m) => m.role === 'user' && /SMALL_TWO/.test(m.content || '')), 'small file was re-parsed, not cached');
  assert.ok(first.some((m) => /small one/.test(m.content || '')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readMemdaCtmHistory returns a fresh array each call — caller mutation cannot poison the cache', () => {
  _clearMemdaHistoryCache();
  const { dir, filePath } = writeBigMemdaJsonl();
  const a = readMemdaCtmHistory(filePath);
  const len = a.length;
  a.push({ role: 'user', content: 'POISON' });
  a.length = 0; // hostile: clear the returned array
  const b = readMemdaCtmHistory(filePath);
  assert.equal(b.length, len, 'cache unaffected by the caller mutating a previously-returned array');
  assert.notEqual(a, b, 'each call returns a distinct array reference');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readMemdaCtmHistory missing file returns [] and does not throw', () => {
  _clearMemdaHistoryCache();
  assert.deepEqual(readMemdaCtmHistory('/no/such/memda/session.jsonl'), []);
  assert.deepEqual(readMemdaCtmHistory(''), []);
});

test('readMemdaCtmHistory attaches a coding_summary part to the turn\'s assistant message (reload persistence)', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', uuid: 'u1', content: 'make index.html', timestamp: '2026-06-28T10:00:00.000Z' },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', content: 'Created index.html.', timestamp: '2026-06-28T10:00:05.000Z' },
    { type: 'memda_part', partType: 'coding_summary', uuid: 'p1', parentUuid: 'a1',
      data: { status: 'completed_with_changes', reason: 'changed_unverified', verified: false, cwd: '/ws/proj',
        changedFiles: [{ path: 'index.html', abs: '/ws/proj/index.html' }], previewUrls: ['http://127.0.0.1:4321/'] },
      timestamp: '2026-06-28T10:00:06.000Z' },
  ]);
  try {
    const msgs = readMemdaCtmHistory(filePath);
    const asst = msgs.filter((m) => m.role === 'assistant').pop();
    // Stored under metadata.codingSummary so it survives the durable DB row store
    // (db._messageRowMeta persists `metadata`, not arbitrary top-level fields).
    const cs = asst.metadata && asst.metadata.codingSummary;
    assert.ok(cs, 'assistant message carries metadata.codingSummary after merge');
    assert.equal(cs.status, 'completed_with_changes');
    assert.deepEqual(cs.changedFiles, [{ path: 'index.html', abs: '/ws/proj/index.html' }]);
    assert.deepEqual(cs.previewUrls, ['http://127.0.0.1:4321/']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory attaches a coding_summary part written BEFORE the assistant entry (real ordering)', () => {
  // CTM writes the coding_summary part just before the turn's final assistant entry
  // (the event fires right before `done`). The assembly must buffer it and stamp it
  // onto that next assistant message.
  const { dir, filePath } = writeJsonl([
    { type: 'user', uuid: 'u1', content: 'make a page', timestamp: '2026-06-28T10:00:00.000Z' },
    { type: 'memda_part', partType: 'coding_summary', uuid: 'p1', parentUuid: 'u1',
      data: { status: 'completed_with_changes', reason: 'changed_unverified', verified: false, cwd: '/ws/proj',
        changedFiles: [{ path: 'about.html', abs: '/ws/proj/about.html' }], previewUrls: ['http://localhost:4399/'] },
      timestamp: '2026-06-28T10:00:05.000Z' },
    { type: 'assistant', uuid: 'a1', parentUuid: 'p1', content: 'Created about.html.', timestamp: '2026-06-28T10:00:06.000Z' },
  ]);
  try {
    const msgs = readMemdaCtmHistory(filePath);
    const asst = msgs.filter((m) => m.role === 'assistant').pop();
    const cs = asst.metadata && asst.metadata.codingSummary;
    assert.ok(cs, 'buffered coding_summary stamped onto the next assistant message');
    assert.equal(cs.status, 'completed_with_changes');
    assert.deepEqual(cs.changedFiles, [{ path: 'about.html', abs: '/ws/proj/about.html' }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory preserves an external action audit as a separate system message', () => {
  const finalAnswer = 'Done. The message was sent.';
  const { dir, filePath } = writeJsonl([
    { type: 'user', uuid: 'u1', content: 'send the message', timestamp: '2026-08-03T10:00:00.000Z' },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', content: finalAnswer, timestamp: '2026-08-03T10:00:01.000Z' },
    { type: 'memda_part', partType: 'external_action_audit', uuid: 'audit1', parentUuid: 'a1',
      data: {
        text: 'Memda action audit\n- Awaiting approval: send Slack message to #ops.',
        source: 'external-action-audit',
        ledger: { actions: [{ id: 'a', status: 'staged', path: 'envelope' }] },
      },
      timestamp: '2026-08-03T10:00:02.000Z' },
  ]);
  try {
    const messages = readMemdaCtmHistory(filePath);
    const assistant = messages.find((message) => message.uuid === 'a1');
    const audit = messages.find((message) => message.uuid === 'audit1');
    assert.equal(assistant.content, finalAnswer);
    assert.equal(audit.role, 'system');
    assert.equal(audit.parentUuid, 'a1');
    assert.equal(audit.metadata.source, 'external-action-audit');
    assert.equal(audit.metadata.externalActionLedger.actions[0].status, 'staged');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- Ordered turn segments (narration / reasoning / tool interleave) ---------
// The memda jsonl interleaves assistant narration (partType:'text') and model
// reasoning (partType:'reasoning') with tool events inside one turn. The fold
// must preserve that order on the activity message's metadata.turnSegments —
// dropping it was the "turn-by-turn text is missing" bug.

function segmentTurnRows() {
  return [
    { type: 'user', uuid: 'u1', content: 'review this work', timestamp: '2026-07-06T10:00:00.000Z' },
    { type: 'memda_part', partType: 'text', uuid: 't1',
      data: { text: "I'll start by inspecting the repo.", messageId: 'am1' },
      timestamp: '2026-07-06T10:00:01.000Z' },
    { type: 'memda_part', partType: 'tool_call', uuid: 'c1', parentUuid: 'u1',
      data: { id: 'tc-1', name: 'run_shell', input: { command: 'git log' }, summary: 'Running run_shell' },
      timestamp: '2026-07-06T10:00:02.000Z' },
    { type: 'memda_part', partType: 'tool_result', uuid: 'r1', parentUuid: 'c1',
      data: { id: 'tc-1', name: 'run_shell', result: 'ok', summary: 'Completed run_shell' },
      timestamp: '2026-07-06T10:00:03.000Z' },
    { type: 'memda_part', partType: 'reasoning', uuid: 'th1',
      data: { text: 'The log shows the fix landed; verify the tests next.', messageId: 'am2' },
      timestamp: '2026-07-06T10:00:04.000Z' },
    { type: 'memda_part', partType: 'text', uuid: 't2',
      data: { text: 'Confirmed: the commits exist. Checking tests now.', messageId: 'am2' },
      timestamp: '2026-07-06T10:00:05.000Z' },
    { type: 'memda_part', partType: 'tool_call', uuid: 'c2', parentUuid: 'r1',
      data: { id: 'tc-2', name: 'run_shell', input: { command: 'npm test' }, summary: 'Running run_shell' },
      timestamp: '2026-07-06T10:00:06.000Z' },
    { type: 'memda_part', partType: 'tool_result', uuid: 'r2', parentUuid: 'c2',
      data: { id: 'tc-2', name: 'run_shell', result: '142 passed', summary: 'Completed run_shell' },
      timestamp: '2026-07-06T10:00:07.000Z' },
    { type: 'assistant', uuid: 'a1', parentUuid: 'r2',
      content: 'Final verdict: the session did solid, real work.', timestamp: '2026-07-06T10:00:08.000Z' },
  ];
}

test('turn segments: tools and reasoning stay ordered while narration has flat-row ownership', () => {
  const { dir, filePath } = writeJsonl(segmentTurnRows());
  try {
    const msgs = readMemdaCtmHistory(filePath);
    const activity = msgs.find((m) => m.metadata && m.metadata.source === 'memda-completed-turn-activity');
    assert.ok(activity, 'completed-turn activity message exists');
    const segments = activity.metadata.turnSegments;
    assert.ok(Array.isArray(segments), 'activity carries metadata.turnSegments');
    assert.deepEqual(segments.map((s) => s.kind), ['tool', 'reasoning', 'tool']);
    assert.match(segments[1].text, /verify the tests next/);
    assert.equal(segments[0].toolCallId, 'tc-1');
    assert.equal(segments[2].toolCallId, 'tc-2');
    assert.equal(msgs.filter((m) => m.metadata?.source === 'memda-text-part').length, 2);
    // The final answer stays the terminal assistant record's content only.
    const asst = msgs.filter((m) => m.role === 'assistant' && !m.liveActivity).pop();
    assert.match(String(asst.content), /Final verdict/);
    assert.doesNotMatch(String(asst.content), /inspecting the repo/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('turn segments preserve reasoning provenance, redaction, and section boundaries', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', uuid: 'u1', content: 'review', timestamp: '2026-08-09T10:00:00.000Z' },
    { type: 'memda_part', partType: 'reasoning', uuid: 'r1', data: {
      text: 'first ', availability: 'enabled', visibility: 'raw', evidence: 'provider_block',
      messageId: 'm1', sectionId: 's1',
    }, timestamp: '2026-08-09T10:00:01.000Z' },
    { type: 'memda_part', partType: 'reasoning', uuid: 'r2', data: {
      text: 'section', availability: 'enabled', visibility: 'raw', evidence: 'provider_block',
      messageId: 'm1', sectionId: 's1',
    }, timestamp: '2026-08-09T10:00:02.000Z' },
    { type: 'memda_part', partType: 'reasoning', uuid: 'r3', data: {
      text: '', redacted: true, availability: 'enabled', visibility: 'redacted', evidence: 'provider_block',
      messageId: 'm1', sectionId: 's2',
    }, timestamp: '2026-08-09T10:00:03.000Z' },
    { type: 'assistant', uuid: 'a1', content: 'Done.', timestamp: '2026-08-09T10:00:04.000Z' },
  ]);
  try {
    const messages = readMemdaCtmHistory(filePath);
    const activity = messages.find((message) => message.metadata?.source === 'memda-completed-turn-activity');
    const reasoning = activity.metadata.turnSegments.filter((segment) => segment.kind === 'reasoning');
    assert.equal(reasoning.length, 2);
    assert.equal(reasoning[0].text, 'first section');
    assert.equal(reasoning[0].visibility, 'raw');
    assert.equal(reasoning[0].sectionId, 's1');
    assert.equal(reasoning[1].text, '');
    assert.equal(reasoning[1].visibility, 'redacted');
    assert.equal(reasoning[1].redacted, true);
    assert.equal(reasoning[1].sectionId, 's2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('turn segments: tool lifecycle timing survives the durable history fold', () => {
  const rows = segmentTurnRows();
  rows[3].data.duration_ms = 1000;
  rows[7].data.durationMs = 1000;
  const { dir, filePath } = writeJsonl(rows);
  try {
    const msgs = readMemdaCtmHistory(filePath);
    const activity = msgs.find((m) => m.metadata && m.metadata.source === 'memda-completed-turn-activity');
    assert.ok(activity, 'completed-turn activity message exists');
    assert.equal(activity.toolCalls[0].startedAt, '2026-07-06T10:00:02.000Z');
    assert.equal(activity.toolCalls[0].completedAt, '2026-07-06T10:00:03.000Z');
    assert.equal(activity.toolCalls[0].duration_ms, 1000);
    assert.equal(activity.toolCalls[1].startedAt, '2026-07-06T10:00:06.000Z');
    assert.equal(activity.toolCalls[1].completedAt, '2026-07-06T10:00:07.000Z');
    assert.equal(activity.toolCalls[1].duration_ms, 1000);
    const toolSegments = activity.metadata.turnSegments.filter((segment) => segment.kind === 'tool');
    assert.deepEqual(toolSegments.map((segment) => segment.timestamp), [
      '2026-07-06T10:00:02.000Z',
      '2026-07-06T10:00:06.000Z',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('turn segments: fully-empty mirrored tool_call twins are ignored (no phantom rows, no segments)', () => {
  // The progress mirror used to write one EMPTY tool_call twin per narration/
  // thinking part (fields lived under event.data). They must not become
  // phantom generic "tool" rows or junk tool segments.
  const rows = segmentTurnRows();
  rows.splice(2, 0, {
    type: 'memda_part', partType: 'tool_call', uuid: 'junk1', parentUuid: 'u1',
    data: { id: '', name: '', input: null, summary: '' },
    timestamp: '2026-07-06T10:00:01.500Z',
  });
  const { dir, filePath } = writeJsonl(rows);
  try {
    const msgs = readMemdaCtmHistory(filePath);
    const activity = msgs.find((m) => m.metadata && m.metadata.source === 'memda-completed-turn-activity');
    assert.ok(activity, 'activity message exists');
    const toolSegments = activity.metadata.turnSegments.filter((s) => s.kind === 'tool');
    assert.equal(toolSegments.length, 2, 'only the two real tool calls become segments');
    assert.ok(activity.toolCalls.every((tc) => tc.name !== 'tool' || tc.summary || tc.args),
      'no phantom generic "tool" entry');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('turn segments: delta parts sharing a messageId coalesce into one flat narration row', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', uuid: 'u1', content: 'go', timestamp: '2026-07-06T10:00:00.000Z' },
    { type: 'memda_part', partType: 'text', uuid: 't1', data: { text: 'Streaming ', messageId: 'am1' }, timestamp: '2026-07-06T10:00:01.000Z' },
    { type: 'memda_part', partType: 'text', uuid: 't2', data: { text: 'narration.', messageId: 'am1' }, timestamp: '2026-07-06T10:00:01.100Z' },
    { type: 'memda_part', partType: 'tool_call', uuid: 'c1', data: { id: 'tc-1', name: 'read_file', input: { path: 'a' }, summary: 'Running read_file' }, timestamp: '2026-07-06T10:00:02.000Z' },
    { type: 'assistant', uuid: 'a1', content: 'Done.', timestamp: '2026-07-06T10:00:03.000Z' },
  ]);
  try {
    const msgs = readMemdaCtmHistory(filePath);
    const narration = msgs.filter((m) => m.metadata?.source === 'memda-text-part');
    assert.equal(narration.length, 1, 'coalesced into one row');
    assert.equal(narration[0].content, 'Streaming narration.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('turn segments: a turn that ends WITHOUT a final keeps narration visible without activity duplication', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', uuid: 'u1', content: 'first', timestamp: '2026-07-06T10:00:00.000Z' },
    { type: 'memda_part', partType: 'text', uuid: 't1', data: { text: 'Partial progress note.', messageId: 'am1' }, timestamp: '2026-07-06T10:00:01.000Z' },
    { type: 'memda_part', partType: 'tool_call', uuid: 'c1', data: { id: 'tc-1', name: 'run_shell', input: { command: 'ls' }, summary: 'Running run_shell' }, timestamp: '2026-07-06T10:00:02.000Z' },
    { type: 'user', uuid: 'u2', content: 'second', timestamp: '2026-07-06T10:01:00.000Z' },
    { type: 'assistant', uuid: 'a2', content: 'Second answer.', timestamp: '2026-07-06T10:01:05.000Z' },
  ]);
  try {
    const msgs = readMemdaCtmHistory(filePath);
    const partial = msgs.find((m) => m.role === 'assistant' && m.metadata && m.metadata.source === 'memda-text-part');
    assert.ok(partial, 'flushed narration becomes the turn-1 assistant bubble');
    assert.match(String(partial.content), /Partial progress note/);
    const activities = msgs.filter((m) => m.metadata && m.metadata.source === 'memda-completed-turn-activity');
    assert.ok(activities.length >= 1, 'turn-1 activity message exists');
    const turn1Segments = (activities[0].metadata.turnSegments || []);
    assert.equal(turn1Segments.some((s) => s.kind === 'narration'), false, 'flat row exclusively owns narration');
    assert.ok(turn1Segments.some((s) => s.kind === 'tool'), 'tool segment retained');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- One failure, one row ---------------------------------------------
// Synthetic fixture (a replayed session, not a real capture): ONE provider failure produced
// THREE user-visible rows — a provider_attempt_error part, a task_failed
// runtime_event landing BETWEEN it and the finalize terminal 'error' part
// (breaking pure adjacency), and the finalize 'error' part itself (byte-
// identical to the attempt part). See packages/agent/coding/stream-processor.js's
// `_failureDedupeKey` (turnId + hash of the message) and this file's
// `_memdaFailureDedupeKey`/`ctx.memdaFailureIndexByKey`.

function memdaFailureDedupeKeyForTest(turnId, message) {
  return require('node:crypto').createHash('sha256')
    .update(String(turnId || '')).update('\0').update(String(message || ''))
    .digest('hex').slice(0, 24);
}

function memdaFailureFixtureRows({ order }) {
  const turnId = 'turn-00000000';
  const messageId = 'assistant-00000000';
  const friendly = 'Anthropic (claude-sonnet): your organization must have data retention enabled to retry.';
  const dedupeKey = memdaFailureDedupeKeyForTest(turnId, friendly);
  const remediation = { label: 'Enable data retention in your Anthropic org settings.', url: 'https://console.anthropic.com/settings/privacy' };
  const parts = {
    attempt: {
      type: 'memda_part', partType: 'provider_attempt_error', timestamp: '2026-01-01T00:00:01.000Z',
      data: {
        message: friendly, rawError: 'raw transport error', messageId, threadId: 'sess', turnId, dedupeKey,
        providerError: { userMessage: friendly, remediation },
      },
    },
    taskFailed: {
      type: 'memda_part', partType: 'runtime_event', timestamp: '2026-01-01T00:00:02.000Z',
      data: {
        type: 'task_failed', name: 'task_failed', status: 'error', threadId: 'sess', turnId,
        data: { messageId, status: 'error', error: friendly, providerError: { userMessage: friendly, remediation }, dedupeKey, turnId },
      },
    },
    terminal: {
      type: 'memda_part', partType: 'error', timestamp: '2026-01-01T00:00:03.000Z',
      data: {
        message: friendly, rawError: 'raw transport error', messageId, threadId: 'sess', turnId, dedupeKey,
        providerError: { userMessage: friendly, remediation },
      },
    },
  };
  return {
    friendly,
    remediation,
    rows: [
      { type: 'user', uuid: 'u1', content: 'do the thing', timestamp: '2026-01-01T00:00:00.000Z' },
      ...order.map((key) => parts[key]),
    ],
  };
}

function memdaErrorLikeRows(messages) {
  return messages.filter((m) => m.role === 'system'
    && (m.runtimeDiagnostic
      || /Memda error/.test(m.content || '')
      || /Run failed/.test(m.content || '')
      || /Child task failed/.test(m.content || '')));
}

test('replaying the failure (attempt, task_failed, terminal) yields exactly ONE user-facing error row', () => {
  const { friendly, rows } = memdaFailureFixtureRows({ order: ['attempt', 'taskFailed', 'terminal'] });
  const { dir, filePath } = writeJsonl(rows);
  try {
    const messages = readMemdaCtmHistory(filePath);
    const errorRows = memdaErrorLikeRows(messages);
    assert.equal(errorRows.length, 1, `expected exactly one error row, got ${JSON.stringify(errorRows.map((m) => m.content))}`);
    assert.match(errorRows[0].content, /Memda error/);
    assert.ok(errorRows[0].content.includes(friendly), 'row carries the classified failure text');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dedupe holds with task_failed interleaved BETWEEN the twin attempt/terminal parts (adjacency broken)', () => {
  // This is the exact ordering from the replayed bug: idx4 attempt, idx5
  // task_failed, idx6 terminal — task_failed is never adjacent
  // to either twin, so an adjacency-only dedupe cannot collapse them.
  const { rows } = memdaFailureFixtureRows({ order: ['attempt', 'taskFailed', 'terminal'] });
  const { dir, filePath } = writeJsonl(rows);
  try {
    const messages = readMemdaCtmHistory(filePath);
    assert.equal(memdaErrorLikeRows(messages).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dedupe also collapses when the terminal part arrives before task_failed', () => {
  const { rows } = memdaFailureFixtureRows({ order: ['attempt', 'terminal', 'taskFailed'] });
  const { dir, filePath } = writeJsonl(rows);
  try {
    const messages = readMemdaCtmHistory(filePath);
    const errorRows = memdaErrorLikeRows(messages);
    assert.equal(errorRows.length, 1);
    // The terminal's richer content wins even though it landed first.
    assert.match(errorRows[0].content, /Memda error/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('attempt evidence still survives when no terminal part ever follows', () => {
  const { friendly, rows } = memdaFailureFixtureRows({ order: ['attempt'] });
  const { dir, filePath } = writeJsonl(rows);
  try {
    const messages = readMemdaCtmHistory(filePath);
    const openActivity = messages.find((m) => m.metadata && m.metadata.source === 'memda-open-turn-activity');
    assert.ok(openActivity, 'open-turn activity row exists');
    const attempts = openActivity.metadata.providerAttempts || [];
    assert.equal(attempts.length, 1);
    assert.ok(attempts[0].message.includes(friendly) || attempts[0].providerError?.userMessage === friendly);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a whole-run task_failed (no taskId) never says "Child task failed"', () => {
  const { rows } = memdaFailureFixtureRows({ order: ['taskFailed'] });
  const { dir, filePath } = writeJsonl(rows);
  try {
    const messages = readMemdaCtmHistory(filePath);
    const row = messages.find((m) => m.runtimeDiagnostic && m.runtimeDiagnostic.eventType === 'task_failed');
    assert.ok(row, 'task_failed row rendered');
    assert.doesNotMatch(row.content, /Child task failed/);
    assert.match(row.content, /Run failed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a genuine subagent task_failed (carries taskId) still says "Child task failed"', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', uuid: 'u1', content: 'spawn a helper', timestamp: '2026-08-05T12:00:00.000Z' },
    {
      type: 'memda_part', partType: 'runtime_event', timestamp: '2026-08-05T12:00:01.000Z',
      data: {
        type: 'task_failed', name: 'task_failed', status: 'error', threadId: 'sess', turnId: 'turn-x',
        data: { taskId: 'task-1', agentId: 'researcher', error: 'the sub-agent crashed' },
      },
    },
  ]);
  try {
    const messages = readMemdaCtmHistory(filePath);
    const row = messages.find((m) => m.runtimeDiagnostic && m.runtimeDiagnostic.eventType === 'task_failed');
    assert.ok(row);
    assert.match(row.content, /Child task failed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a long classified userMessage carrying the remediation sentence past 200 chars is never truncated', () => {
  // Reproduces the live cut's shape: the actionable "must have data retention
  // enabled" sentence sits well past the old 200-char boundary. A prior fix
  // ensures a classified provider error's `userMessage` (not raw JSON) is what
  // callers hand this reader — this test locks in that runtimeEventSummary
  // prefers that classified copy WHOLE instead of re-truncating it.
  const longClassified = 'Anthropic (claude-sonnet): ' + 'x'.repeat(220)
    + ' Your organization or workspace must have data retention enabled to retry.';
  const { dir, filePath } = writeJsonl([
    { type: 'user', uuid: 'u1', content: 'go', timestamp: '2026-08-05T12:00:00.000Z' },
    {
      type: 'memda_part', partType: 'runtime_event', timestamp: '2026-08-05T12:00:01.000Z',
      data: {
        type: 'task_failed', name: 'task_failed', status: 'error', threadId: 'sess', turnId: 'turn-y',
        data: { messageId: 'm1', status: 'error', error: 'raw fallback text', providerError: { userMessage: longClassified } },
      },
    },
  ]);
  try {
    const messages = readMemdaCtmHistory(filePath);
    const row = messages.find((m) => m.runtimeDiagnostic && m.runtimeDiagnostic.eventType === 'task_failed');
    assert.ok(row);
    assert.match(row.content, /must have data retention enabled/, 'remediation-bearing tail survives past 200 chars');
    assert.ok(row.content.includes(longClassified), 'classified userMessage kept whole, not re-truncated');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a raw reason with no classified userMessage still falls back to a bounded, non-throwing truncation', () => {
  // Documents the boundary of the fix: it prefers the classified
  // userMessage over a truncated raw reason — when NO classified copy exists
  // at all (the earlier shape this reader must still tolerate), the raw
  // fallback is still length-bounded so one pathological event body cannot
  // blow up a summary row. This is expected, not a regression.
  const longRaw = 'y'.repeat(400);
  const { dir, filePath } = writeJsonl([
    { type: 'user', uuid: 'u1', content: 'go', timestamp: '2026-08-05T12:00:00.000Z' },
    {
      type: 'memda_part', partType: 'runtime_event', timestamp: '2026-08-05T12:00:01.000Z',
      data: {
        type: 'task_failed', name: 'task_failed', status: 'error', threadId: 'sess', turnId: 'turn-z',
        data: { messageId: 'm1', status: 'error', error: longRaw },
      },
    },
  ]);
  try {
    const messages = readMemdaCtmHistory(filePath);
    const row = messages.find((m) => m.runtimeDiagnostic && m.runtimeDiagnostic.eventType === 'task_failed');
    assert.ok(row);
    assert.ok(row.content.length < 400, 'bounded fallback, not the full 400-char raw body');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('when a classified userMessage + remediation exist, the notice prefers them whole (never truncated)', () => {
  const { rows, friendly, remediation } = memdaFailureFixtureRows({ order: ['taskFailed'] });
  const { dir, filePath } = writeJsonl(rows);
  try {
    const messages = readMemdaCtmHistory(filePath);
    const row = messages.find((m) => m.runtimeDiagnostic && m.runtimeDiagnostic.eventType === 'task_failed');
    assert.ok(row);
    assert.ok(row.content.includes(friendly), 'full classified userMessage present, not truncated');
    assert.ok(row.content.includes(remediation.label), 'remediation label survives');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('turn segments: oversized narration is capped, and reasoning marks the turn as thinking', () => {
  const huge = 'y'.repeat(30000);
  const { dir, filePath } = writeJsonl([
    { type: 'user', uuid: 'u1', content: 'go', timestamp: '2026-07-06T10:00:00.000Z' },
    { type: 'memda_part', partType: 'reasoning', uuid: 'th1', data: { text: 'deliberating…', messageId: 'am1' }, timestamp: '2026-07-06T10:00:01.000Z' },
    { type: 'memda_part', partType: 'text', uuid: 't1', data: { text: huge, messageId: 'am2' }, timestamp: '2026-07-06T10:00:02.000Z' },
    { type: 'memda_part', partType: 'tool_call', uuid: 'c1', data: { id: 'tc-1', name: 'run_shell', input: { command: 'ls' }, summary: 'Running run_shell' }, timestamp: '2026-07-06T10:00:03.000Z' },
    { type: 'assistant', uuid: 'a1', content: 'Done.', timestamp: '2026-07-06T10:00:04.000Z' },
  ]);
  try {
    const msgs = readMemdaCtmHistory(filePath);
    const activity = msgs.find((m) => m.metadata && m.metadata.source === 'memda-completed-turn-activity');
    const segments = activity.metadata.turnSegments;
    assert.equal(segments.some((s) => s.kind === 'narration'), false);
    assert.equal(activity.metadata.turnSegmentsDroppedChars, 10000);
    assert.ok(segments.some((s) => s.kind === 'reasoning'), 'reasoning segment present');
    // Real reasoning replaces the synthetic think row (no duplicate spinner entry).
    assert.ok(!activity.toolCalls.some((tc) => tc.name === 'think'),
      'no synthetic think row when real reasoning segments exist');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
