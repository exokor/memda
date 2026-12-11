'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CodingSessionIndex } = require('../coding/session-index');
const { CodingTranscript } = require('../coding/transcript-writer');
const { WorkspaceReplay } = require('../coding/workspace-replay');
const { ToolRegistry } = require('../coding/tool-registry');

test('CodingSessionIndex lists, searches, and loads Memda JSONL sessions', async () => {
  const { sessionsDir, repoDir, cleanup } = makeWorkspace();
  try {
    const replay = new WorkspaceReplay({ sessionsDir, now: fixedClock() });
    const transcript = new CodingTranscript({
      sessionId: 'session-a',
      replay,
      cwd: repoDir,
      modelId: 'deepseek-v4-pro',
      modelProvider: 'deepseek',
      now: fixedClock(),
    });
    await transcript.ensureSession({ label: 'Project Falcon fix' });
    await transcript.appendUserMessage('Fix Project Falcon launch flow');
    await transcript.appendToolCall({ id: 'tool-1', name: 'read_file', input: { path: 'src/app.js' } });
    await transcript.appendToolResult({ id: 'tool-1', name: 'read_file', result: 'ok' });
    await transcript.appendAssistantMessage('Falcon launch flow is fixed');

    const index = new CodingSessionIndex({ sessionsDir, replay });
    const listed = await index.listSessions({ limit: 10 });
    assert.equal(listed.source, 'memda-jsonl');
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.sessions[0].sessionId, 'session-a');
    assert.equal(listed.sessions[0].toolCount, 2);

    const searched = await index.searchSessions({ query: 'Falcon launch' });
    assert.equal(searched.results.length, 1);
    assert.equal(searched.results[0].source_layer, 'memda-jsonl');
    assert.match(searched.results[0].snippet, /Falcon/);

    const loaded = await index.getSession('session-a');
    assert.equal(loaded.session.title, 'Project Falcon fix');
    assert.deepEqual(loaded.messages.map((message) => message.role), ['user', 'assistant']);
    assert.deepEqual(loaded.tools.map((part) => part.partType), ['tool_call', 'tool_result']);
  } finally {
    cleanup();
  }
});

test('ToolRegistry exposes Memda session tools when a session index is configured', async () => {
  const { sessionsDir, repoDir, cleanup } = makeWorkspace();
  try {
    const replay = new WorkspaceReplay({ sessionsDir, now: fixedClock() });
    const transcript = new CodingTranscript({ sessionId: 'session-b', replay, cwd: repoDir, now: fixedClock() });
    await transcript.ensureSession({ label: 'Session tools' });
    await transcript.appendUserMessage('Investigate session tool search');
    await transcript.appendAssistantMessage('Done');

    const registry = new ToolRegistry({
      sessionIndex: new CodingSessionIndex({ sessionsDir, replay }),
    });
    const defs = await registry.getDefinitions({ toolsets: ['sessions'] });
    assert.ok(defs.some((tool) => tool.name === 'session_search'));
    assert.ok(defs.some((tool) => tool.name === 'session_load'));

    const search = await registry.execute('session_search', { query: 'tool search' });
    assert.equal(search.results[0].session_id, 'session-b');

    const loaded = await registry.execute('session_load', { sessionId: 'session-b', limit: 10 });
    assert.equal(loaded.session.sessionId, 'session-b');
    assert.equal(loaded.messages.length, 2);
  } finally {
    cleanup();
  }
});

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-session-index-'));
  const sessionsDir = path.join(root, 'sessions');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  return {
    root,
    sessionsDir,
    repoDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function fixedClock() {
  let n = 0;
  return () => `2026-05-04T10:00:${String(n++).padStart(2, '0')}.000Z`;
}
