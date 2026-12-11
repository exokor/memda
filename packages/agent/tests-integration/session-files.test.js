'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const {
  SESSION_SCHEMA,
  createSessionRecorder,
  listSessionFiles,
  readSessionFile,
  resolveSessionFile,
} = require('../session-files');
// packages/agent/eval/** is personal (routing rule removed-7): the transcript evaluator is an optional
// require. Absent (memda-oss), the cases that read it are skipped by their own `skip:` option.
let detectTranscriptSource = null;
let parseTranscriptJsonl = null;
try { ({ detectTranscriptSource, parseTranscriptJsonl } = require('../eval/session-transcripts')); } // export: optional (eval is personal)
catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }

describe('Memda session files', () => {
  let tmpDir;
  let repoDir;
  let previousSessionDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-session-files-'));
    repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    previousSessionDir = process.env.MEMDA_SESSION_DIR;
    process.env.MEMDA_SESSION_DIR = path.join(tmpDir, 'sessions');
  });

  afterEach(() => {
    if (previousSessionDir == null) delete process.env.MEMDA_SESSION_DIR;
    else process.env.MEMDA_SESSION_DIR = previousSessionDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes text-only JSONL with parent UUID chaining', async () => {
    const recorder = createSessionRecorder({ sessionId: 'source:ctm/session', channel: 'ctm', cwd: repoDir });
    recorder.appendMessage('user', 'Implement a durable session transcript for this Memda chat');
    recorder.appendMessage('assistant', [
      { type: 'text', text: 'I will add the transcript writer.' },
      { type: 'tool_use', id: 'tu1', name: 'write_file', input: { file_path: path.join(repoDir, 'packages/agent/session-files.js') } },
    ], { model: 'mock-model', provider: 'mock', final: true });
    recorder.appendMessage('user', [
      { type: 'tool_result', tool_use_id: 'tu1', content: 'ok' },
    ], { synthetic: true, reason: 'tool_results' });

    await recorder.flush();
    const { filePath, events } = await readSessionFile({ sessionId: 'source:ctm/session', cwd: repoDir });
    assert.equal(filePath, resolveSessionFile({ sessionId: 'source:ctm/session', cwd: repoDir }).filePath);
    assert.equal(events.length, 2);
    assert.equal(events[0].type, 'user');
    assert.equal(events[0].memda.schema, SESSION_SCHEMA);
    assert.equal(events[1].parentUuid, events[0].uuid);
    assert.equal(events[1].message.content, 'I will add the transcript writer.');
    assert.doesNotMatch(JSON.stringify(events), /tool_use|tool_result|write_file/);
    assert.ok(fs.existsSync(filePath));
  });

  it('resumes an existing file instead of overwriting it', async () => {
    const first = createSessionRecorder({ sessionId: 'resume-test', channel: 'ctm', cwd: repoDir });
    first.appendMessage('user', 'First user turn with enough text to replay later');
    await first.flush();
    const before = (await readSessionFile({ sessionId: 'resume-test', cwd: repoDir })).events;

    const second = createSessionRecorder({ sessionId: 'resume-test', channel: 'ctm', cwd: repoDir });
    second.appendMessage('assistant', 'Second process response', { final: true });
    await second.flush();
    const after = (await readSessionFile({ sessionId: 'resume-test', cwd: repoDir })).events;

    assert.equal(after.length, before.length + 1);
    assert.equal(after.at(-1).parentUuid, before.at(-1).uuid);
  });

  it('records an explicit sibling parent and advances later records from that sibling', async () => {
    const recorder = createSessionRecorder({ sessionId: 'sibling-test', channel: 'ctm', cwd: repoDir });
    const root = recorder.appendMessage('user', 'Root prompt');
    recorder.appendMessage('assistant', 'First answer', { final: true });
    const sibling = recorder.appendMessage('user', 'Edited root prompt', {
      uuid: 'edited-user',
      parentUuid: null,
    });
    const answer = recorder.appendMessage('assistant', 'Edited answer', { final: true });
    await recorder.flush();
    const { events } = await readSessionFile({ sessionId: 'sibling-test', cwd: repoDir });
    const edited = events.find((event) => event.uuid === 'edited-user');
    const editedAnswer = events.find((event) => event.uuid === answer.uuid);
    assert.ok(root.uuid);
    assert.equal(sibling.uuid, 'edited-user');
    assert.equal(edited.parentUuid, null);
    assert.equal(editedAnswer.parentUuid, 'edited-user');
  });

  it('is parsed by the real transcript evaluator as Memda source', { skip: !parseTranscriptJsonl && 'eval module not in this tree' }, async () => {
    const recorder = createSessionRecorder({ sessionId: 'eval-test', channel: 'ctm', cwd: repoDir });
    recorder.appendMessage('user', 'Fix the failing route handler and add regression tests');
    recorder.appendMessage('assistant', [
      { type: 'text', text: 'I edited the route handler.' },
      { type: 'tool_use', name: 'write_file', input: { file_path: path.join(repoDir, 'src/server.js') } },
    ], { final: true });

    await recorder.flush();
    const { filePath, events } = await readSessionFile({ sessionId: 'eval-test', cwd: repoDir });
    assert.equal(detectTranscriptSource(filePath, events), 'memda');
    const session = parseTranscriptJsonl(filePath, { repoPath: repoDir });
    assert.equal(session.source, 'memda');
    assert.deepEqual(session.userMessages, ['Fix the failing route handler and add regression tests']);
    assert.deepEqual(session.filesEdited, []);
    assert.deepEqual(session.assistantMessages, ['I edited the route handler.']);
  });

  it('routes full trajectories only to an explicit separate artifact root', async () => {
    const previousEnabled = process.env.MEMDA_TRAJECTORY_ARTIFACTS;
    const previousRoot = process.env.MEMDA_TRAJECTORY_ARTIFACT_ROOT;
    const artifactRoot = path.join(tmpDir, 'training-artifacts');
    process.env.MEMDA_TRAJECTORY_ARTIFACTS = '1';
    process.env.MEMDA_TRAJECTORY_ARTIFACT_ROOT = artifactRoot;
    try {
      const recorder = createSessionRecorder({
        sessionId: 'artifact-opt-in', channel: 'eval', cwd: repoDir,
        metadata: { provider: 'claude' },
      });
      recorder.appendMessage('user', 'Evaluate this trajectory');
      recorder.appendMessage('assistant', [
        { type: 'text', text: 'Final answer' },
        { type: 'tool_use', name: 'TOOL_CANARY', input: { apiKey: 'sk-secret-canary' } },
      ], { final: true });
      await recorder.flush();

      const session = await readSessionFile({ sessionId: 'artifact-opt-in', cwd: repoDir });
      assert.doesNotMatch(JSON.stringify(session.events), /TOOL_CANARY|secret-canary/);
      const dataFile = fs.readdirSync(artifactRoot).find((name) => name.endsWith('.jsonl.gz'));
      const artifact = zlib.gunzipSync(fs.readFileSync(path.join(artifactRoot, dataFile))).toString('utf8');
      assert.match(artifact, /TOOL_CANARY/);
      assert.doesNotMatch(artifact, /secret-canary/);
    } finally {
      if (previousEnabled == null) delete process.env.MEMDA_TRAJECTORY_ARTIFACTS;
      else process.env.MEMDA_TRAJECTORY_ARTIFACTS = previousEnabled;
      if (previousRoot == null) delete process.env.MEMDA_TRAJECTORY_ARTIFACT_ROOT;
      else process.env.MEMDA_TRAJECTORY_ARTIFACT_ROOT = previousRoot;
    }
  });

  it('lists recent session files', async () => {
    const recorder = createSessionRecorder({ sessionId: 'listed-session', channel: 'ctm', cwd: repoDir });
    recorder.appendMessage('user', 'List this session file');

    await recorder.flush();
    const files = await listSessionFiles({ rootDir: process.env.MEMDA_SESSION_DIR, limit: 10 });
    assert.equal(files.length, 1);
    assert.match(files[0].filePath, /listed-session\.jsonl$/);
    assert.ok(files[0].size > 0);
  });
});
