'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const memdaTranscript = require('../lib/memda-transcript');
const { parseSessionFile, getAllSessionFiles, getAllSessionFilesAsync } = require('../session-utils');
// packages/agent/eval/** is personal, so the transcript evaluator is an optional
// require: absent (memda-oss), the one case that replays through it is skipped.
let parseTranscriptJsonl = null;
try { ({ parseTranscriptJsonl } = require('@memda/agent/eval/session-transcripts')); } // export: optional (eval is personal)
catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }

test('Memda transcript writer emits Claude-shaped messages and parser metadata', { skip: !parseTranscriptJsonl && 'eval module not in this tree' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-transcript-'));
  const filePath = memdaTranscript.sessionPath(root, '11111111-1111-4111-8111-111111111111');
  const cwd = '/tmp/memda-fixture-repo';

  const meta = memdaTranscript.createSession(filePath, {
    sessionId: '11111111-1111-4111-8111-111111111111',
    chatSessionId: 'memda-chat-1',
    cwd,
    label: 'Memda transcript test',
    modelId: 'deepseek-v4-pro',
    modelProvider: 'deepseek',
    agentMode: 'coding',
    agentKind: 'memda-coding',
    taskType: 'coding',
    timestamp: '2026-04-29T10:00:00.000Z',
  });
  const user = memdaTranscript.appendUserMessage(filePath, {
    sessionId: '11111111-1111-4111-8111-111111111111',
    chatSessionId: 'memda-chat-1',
    parentUuid: meta.uuid,
    cwd,
    text: 'Implement the Memda transcript bridge',
    modelId: 'deepseek-v4-pro',
    modelProvider: 'deepseek',
    timestamp: '2026-04-29T10:00:01.000Z',
  });
  const part = memdaTranscript.appendPart(filePath, {
    sessionId: '11111111-1111-4111-8111-111111111111',
    chatSessionId: 'memda-chat-1',
    parentUuid: user.uuid,
    cwd,
    partType: 'tool_call',
    data: { name: 'apply_patch', input: { path: 'server.js' } },
    timestamp: '2026-04-29T10:00:02.000Z',
  });
  memdaTranscript.appendAssistantMessage(filePath, {
    sessionId: '11111111-1111-4111-8111-111111111111',
    chatSessionId: 'memda-chat-1',
    parentUuid: part.uuid,
    cwd,
    text: 'Done.',
    model: 'deepseek-v4-pro',
    provider: 'deepseek',
    tokens: { input: 12, output: 3 },
    cost: 0.001,
    timestamp: '2026-04-29T10:00:03.000Z',
  });

  // appendRecord/appendPart/appendUserMessage/appendAssistantMessage now write
  // via the per-file async appender by default (CTM_TRANSCRIPT_ASYNC_APPEND !== '0') --
  // their return value is still synchronous (offset/bytes/uuid), but the actual disk write
  // is only guaranteed to have landed after flushAll() resolves.
  await memdaTranscript.flushAll();
  const rows = fs.readFileSync(filePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(rows.map((row) => row.type), ['session_meta', 'user', 'memda_part', 'assistant']);
  const persistedMeta = memdaTranscript.readSessionMeta(filePath);
  assert.equal(persistedMeta.sessionId, '11111111-1111-4111-8111-111111111111');
  assert.equal(persistedMeta.chatSessionId, 'memda-chat-1');
  assert.equal(rows[0].agentMode, 'coding');
  assert.equal(rows[0].agentKind, 'memda-coding');
  assert.equal(rows[0].taskType, 'coding');
  assert.equal(rows[1].message.role, 'user');
  assert.equal(rows[1].message.content[0].text, 'Implement the Memda transcript bridge');
  assert.equal(rows[3].message.role, 'assistant');
  assert.equal(rows[3].message.model, 'deepseek-v4-pro');

  const parsed = parseSessionFile(filePath, root, memdaTranscript.MEMDA_PROJECT_ENTRY);
  assert.equal(parsed.agent, 'memda');
  assert.equal(parsed.cwd, cwd);
  assert.equal(parsed.firstMessage, 'Implement the Memda transcript bridge');
  assert.equal(parsed.modelId, 'deepseek-v4-pro');
  assert.equal(parsed.modelProvider, 'deepseek');
  assert.equal(parsed.jsonlPath, filePath);

  const replay = parseTranscriptJsonl(filePath, { minPromptChars: 10 });
  assert.equal(replay.source, 'memda');
  assert.equal(replay.cwd, cwd);
  assert.deepEqual(replay.userMessages, ['Implement the Memda transcript bridge']);
  assert.deepEqual(replay.assistantMessages, ['Done.']);
  assert.equal(replay.toolCalls[0].name, 'apply_patch');

  fs.rmSync(root, { recursive: true, force: true });
});

test('Memda session scanner includes configured JSONL session directory', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-scan-'));
  const oldDir = process.env.MEMDA_SESSIONS_DIR;
  process.env.MEMDA_SESSIONS_DIR = root;
  try {
    const filePath = memdaTranscript.sessionPath(root, '22222222-2222-4222-8222-222222222222');
    memdaTranscript.createSession(filePath, {
      sessionId: '22222222-2222-4222-8222-222222222222',
      cwd: '/tmp/scan-repo',
      modelId: 'deepseek-v4-pro',
      modelProvider: 'deepseek',
    });

    const found = getAllSessionFiles().filter((entry) => entry.filePath === filePath);
    assert.equal(found.length, 1);
    assert.equal(found[0].projectEntry, memdaTranscript.MEMDA_PROJECT_ENTRY);
    assert.equal(found[0].sessionId, '22222222-2222-4222-8222-222222222222');
    // Drain the queued session_meta append before the directory is removed below, or the
    // async write races the cleanup and logs a spurious ENOENT.
    await memdaTranscript.flushAll();
  } finally {
    if (oldDir === undefined) delete process.env.MEMDA_SESSIONS_DIR;
    else process.env.MEMDA_SESSIONS_DIR = oldDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Memda session scanner ignores legacy bare JSONL when canonical memda-prefixed sibling exists', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-scan-canonical-'));
  const oldDir = process.env.MEMDA_SESSIONS_DIR;
  process.env.MEMDA_SESSIONS_DIR = root;
  try {
    const ctmId = '44444444-4444-4444-8444-444444444444';
    const legacyPath = memdaTranscript.sessionPath(root, ctmId);
    const canonicalPath = memdaTranscript.sessionPath(root, `memda-${ctmId}`);
    memdaTranscript.createSession(legacyPath, {
      sessionId: ctmId,
      cwd: '/tmp/legacy-memda-repo',
      modelId: 'deepseek-v4-pro',
      modelProvider: 'deepseek',
    });
    memdaTranscript.createSession(canonicalPath, {
      sessionId: `memda-${ctmId}`,
      cwd: '/tmp/canonical-memda-repo',
      modelId: 'claude-opus-4-8',
      modelProvider: 'anthropic',
    });

    const syncFound = getAllSessionFiles().filter((entry) => entry.projectEntry === memdaTranscript.MEMDA_PROJECT_ENTRY);
    assert.equal(syncFound.some((entry) => entry.filePath === legacyPath), false);
    assert.equal(syncFound.some((entry) => entry.filePath === canonicalPath), true);

    const asyncFound = (await getAllSessionFilesAsync()).filter((entry) => entry.projectEntry === memdaTranscript.MEMDA_PROJECT_ENTRY);
    assert.equal(asyncFound.some((entry) => entry.filePath === legacyPath), false);
    assert.equal(asyncFound.some((entry) => entry.filePath === canonicalPath), true);
  } finally {
    if (oldDir === undefined) delete process.env.MEMDA_SESSIONS_DIR;
    else process.env.MEMDA_SESSIONS_DIR = oldDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Memda user transcript stores attachment metadata without inline data', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-attachments-'));
  const filePath = memdaTranscript.sessionPath(root, '33333333-3333-4333-8333-333333333333');

  try {
    memdaTranscript.createSession(filePath, {
      sessionId: '33333333-3333-4333-8333-333333333333',
      cwd: '/tmp/memda-attachment-repo',
    });
    memdaTranscript.appendUserMessage(filePath, {
      sessionId: '33333333-3333-4333-8333-333333333333',
      text: 'Use [Image #1]',
      attachments: [{
        type: 'image',
        label: '[Image #1]',
        name: 'plan.png',
        filename: 'plan.png',
        data: 'data:image/png;base64,AAA',
        path: '/tmp/memda-images/plan.png',
        url: '/api/images/file/plan.png',
        mediaType: 'image/png',
        imageWidth: 800,
        imageHeight: 600,
      }],
    });

    await memdaTranscript.flushAll();
    const rows = fs.readFileSync(filePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(rows[1].attachments.length, 1);
    assert.equal(rows[1].attachments[0].label, '[Image #1]');
    assert.equal(rows[1].attachments[0].filename, 'plan.png');
    assert.equal(rows[1].attachments[0].url, '/api/images/file/plan.png');
    assert.equal(rows[1].attachments[0].mediaType, 'image/png');
    assert.equal(rows[1].attachments[0].imageWidth, 800);
    assert.equal(rows[1].attachments[0].data, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Memda root edit transcript stores explicit branch provenance', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-root-edit-'));
  const filePath = memdaTranscript.sessionPath(root, '55555555-5555-4555-8555-555555555555');
  try {
    memdaTranscript.createSession(filePath, {
      sessionId: '55555555-5555-4555-8555-555555555555',
      cwd: '/tmp/memda-root-edit',
    });
    memdaTranscript.appendUserMessage(filePath, {
      sessionId: '55555555-5555-4555-8555-555555555555',
      uuid: 'edited-root',
      parentUuid: null,
      text: 'Edited root prompt',
      branchEdit: true,
      forkedFromMessageId: 'original-root',
      branchId: 'branch-edited-root',
    });

    await memdaTranscript.flushAll();
    const rows = fs.readFileSync(filePath, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows[1].branchEdit, true);
    assert.equal(rows[1].forkedFromMessageId, 'original-root');
    assert.equal(rows[1].branchId, 'branch-edited-root');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Memda transcript default ignores CTM data directory', () => {
  const ctmDir = path.join(os.tmpdir(), 'ctm-owned-data');
  const memdaDataDir = path.join(os.tmpdir(), 'memda-owned-data');

  assert.equal(
    memdaTranscript.defaultSessionsDir({ CTM_DATA_DIR: ctmDir }),
    path.join(os.homedir(), '.memda', 'sessions')
  );
  assert.equal(
    memdaTranscript.defaultSessionsDir({ CTM_DATA_DIR: ctmDir, MEMDA_DATA_DIR: memdaDataDir }),
    path.join(memdaDataDir, 'sessions')
  );
});

test('Memda conversation seeding materializes one rebased active path', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-seed-'));
  const filePath = memdaTranscript.sessionPath(root, 'child-chat');
  try {
    const meta = memdaTranscript.createSession(filePath, {
      sessionId: 'child-ctm',
      chatSessionId: 'child-chat',
      cwd: '/tmp/branch-repo',
    });
    const seeded = memdaTranscript.seedConversation(filePath, {
      sessionId: 'child-ctm',
      chatSessionId: 'child-chat',
      cwd: '/tmp/branch-repo',
      parentUuid: meta.uuid,
      messages: [
        { role: 'user', uuid: 'u-root', content: 'Root prompt' },
        { role: 'assistant', uuid: 'a-root', content: 'Root answer', model: 'mock-model' },
        { role: 'user', uuid: 'u-edited', content: 'Edited follow-up' },
      ],
    });
    await memdaTranscript.flushAll();
    const rows = fs.readFileSync(filePath, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(rows.slice(1).map((row) => row.uuid), ['u-root', 'a-root', 'u-edited']);
    assert.deepEqual(rows.slice(1).map((row) => row.parentUuid), [meta.uuid, 'u-root', 'a-root']);
    assert.equal(seeded.lastUuid, 'u-edited');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
