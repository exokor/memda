'use strict';

// One unreadable memory file must not abort the whole import, must be counted, and
// must never look like a deletion.
//
// Everything below runs against temp directories and a cloned temp brain. NO live data dir is opened,
// no server, no port, no sleep.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain');
const ingest = require('../loops/ingest');
const ClaudeMemoryAdapter = require('../adapters/claude-memory');
const CodexMemoryAdapter = require('../adapters/codex-memory');

// fs.readFileSync throws errno -11 on a cloud-storage online-only placeholder. A plain object (no .code, no .message) proves errnoName uses errno only.
const PLACEHOLDER_ERRNO = -11;

let tmpDir;
let claudeRoot;
let claudeMemDir;
let codexRoot;

function writeClaudeNote(dir, base, name) {
  fs.writeFileSync(path.join(dir, base), `---\nname: ${name}\ndescription: ${name} description\nmetadata:\n  type: project\n  modified: 2026-10-01T00:00:00.000Z\n---\n\n${name} body text.\n`);
}

function writeCodexNote(dir, base, name) {
  fs.writeFileSync(path.join(dir, base), `---\nname: ${name}\ndescription: ${name} description\nproject: proj\n---\n\n${name} body text.\n`);
}

// Stub fs.readFileSync for exactly one path so _item()/the read throws the placeholder error. Scoped
// to the test via t.mock, so it is restored automatically (and never leaks into cloneDb or the reader).
function stubUnreadable(t, target, error) {
  const original = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (String(file) === target) throw error;
    return original(file, ...rest);
  });
}

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-file-unreadable-'));
  cloneDb(tmpDir, { brainModule: brain, name: 'brain.db' });

  claudeRoot = path.join(tmpDir, 'claude-projects');
  claudeMemDir = path.join(claudeRoot, 'proj-a', 'memory');
  fs.mkdirSync(claudeMemDir, { recursive: true });
  writeClaudeNote(claudeMemDir, 'a-project.md', 'a-project');
  writeClaudeNote(claudeMemDir, 'b-project.md', 'b-project');
  writeClaudeNote(claudeMemDir, 'c-project.md', 'c-project');

  codexRoot = path.join(tmpDir, 'codex-memories');
  fs.mkdirSync(codexRoot, { recursive: true });
  writeCodexNote(codexRoot, 'a-note.md', 'a-note');
  writeCodexNote(codexRoot, 'b-note.md', 'b-note');
  writeCodexNote(codexRoot, 'c-note.md', 'c-note');
});

after(() => {
  try { brain.closeDb(true); } catch { /* expected: the db may already be closed */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('the memory-file importer survives an unreadable file', () => {
  it('a scan skips the unreadable file and cursorState() counts it by errno name', (t) => {
    const bad = path.join(claudeMemDir, 'b-project.md');
    const adapter = new ClaudeMemoryAdapter({ roots: [claudeRoot] });
    stubUnreadable(t, bad, { errno: PLACEHOLDER_ERRNO });

    const items = adapter.scan();

    assert.equal(items.length, 2, 'two readable files return, the unreadable one is skipped');
    assert.deepEqual(items.map((item) => item.source_id).sort(), ['proj-a/a-project.md', 'proj-a/c-project.md']);
    const cursor = adapter.cursorState();
    assert.equal(cursor.unreadable_total, 1);
    assert.deepEqual(cursor.unreadable_by_code, { ERRNO_11: 1 });
  });

  it('reconcile() never tombstones an unreadable file but tombstones a genuinely absent one', async (t) => {
    const bad = path.join(claudeMemDir, 'b-project.md');
    const adapter = new ClaudeMemoryAdapter({ roots: [claudeRoot] });
    adapter.loadCursor({ shas: { 'proj-a/b-project.md': 'sha-b', 'proj-a/gone-project.md': 'sha-gone' } });
    stubUnreadable(t, bad, { errno: PLACEHOLDER_ERRNO });

    await adapter.poll();

    const tombstoned = [];
    const result = await adapter.reconcile({
      tombstone: async (source, sourceId) => { tombstoned.push(sourceId); return true; },
    });

    assert.ok(!tombstoned.includes('proj-a/b-project.md'), 'a skipped (unreadable) file is never a deletion');
    assert.ok(tombstoned.includes('proj-a/gone-project.md'), 'a recorded file absent from disk is still deleted');
    assert.equal(result.tombstoned, 1);
  });

  it('the skip line prints once, on the tick the count changes, and not again', async (t) => {
    const bad = path.join(claudeMemDir, 'b-project.md');
    const adapter = new ClaudeMemoryAdapter({ roots: [claudeRoot] });
    const logs = [];
    t.mock.method(console, 'log', (...args) => { logs.push(args.join(' ')); });

    // A tick with no unreadable file establishes the "0" count (a change to a non-zero value logs).
    await ingest.runOnce([adapter]);
    assert.deepEqual(logs.filter((line) => line.includes('unreadable files')), [], 'a healthy tick prints no skip line');

    stubUnreadable(t, bad, { errno: PLACEHOLDER_ERRNO });
    await ingest.runOnce([adapter]);
    const first = logs.filter((line) => line === '[ingest] claude-memory unreadable files: 1 (ERRNO_11=1)');
    assert.equal(first.length, 1, `expected exactly one skip line, saw ${JSON.stringify(logs)}`);

    logs.length = 0;
    await ingest.runOnce([adapter]);
    assert.deepEqual(logs.filter((line) => line.includes('unreadable files')), [], 'the same count must not log again');
  });

  it('after a tick the ingest checkpoint carries the unreadable counts', async (t) => {
    const bad = path.join(claudeMemDir, 'b-project.md');
    const adapter = new ClaudeMemoryAdapter({ roots: [claudeRoot] });
    stubUnreadable(t, bad, { errno: PLACEHOLDER_ERRNO });

    await ingest.runOnce([adapter]);

    const row = brain.getCheckpoint('ingest:claude-memory');
    assert.ok(row, 'the adapter checkpoint row exists');
    const metadata = JSON.parse(row.metadata);
    assert.equal(metadata.unreadable_total, 1);
    assert.deepEqual(metadata.unreadable_by_code, { ERRNO_11: 1 });
  });

  it('an adapter that throws writes a checkpoint row with error_code and no message text', async (t) => {
    const adapter = new ClaudeMemoryAdapter({ roots: [claudeRoot] });
    const secret = 'EACCES: permission denied, scandir /private/secret-place';
    const original = fs.readdirSync;
    t.mock.method(fs, 'readdirSync', (target, ...rest) => {
      if (String(target) === claudeRoot) { const error = new Error(secret); error.code = 'EACCES'; throw error; }
      return original(target, ...rest);
    });

    const before = brain.getCheckpoint('ingest:claude-memory')?.last_memory_at || null;
    await ingest.runOnce([adapter]);

    const row = brain.getCheckpoint('ingest:claude-memory');
    assert.ok(row && row.metadata, 'the failure row exists');
    const metadata = JSON.parse(row.metadata);
    assert.equal(metadata.adapter, 'claude-memory');
    assert.equal(metadata.error_code, 'EACCES');
    assert.ok(metadata.failed_at, 'the failure row records when');
    assert.equal(row.metadata.includes('secret'), false, 'no error text is stored in the row');
    assert.equal(row.metadata.includes('permission'), false, 'no error text is stored in the row');
    assert.equal(row.last_memory_at, before, 'last_memory_at is left unchanged');
  });

  it('the Codex adapter skips, counts, and reconciles the same way', async (t) => {
    const bad = path.join(codexRoot, 'b-note.md');

    const scanner = new CodexMemoryAdapter({ root: codexRoot });
    stubUnreadable(t, bad, { errno: PLACEHOLDER_ERRNO });
    const items = scanner.scan();
    assert.equal(items.length, 2, 'two readable files return, the unreadable one is skipped');
    assert.deepEqual(items.map((item) => item.source_id).sort(), ['a-note.md', 'c-note.md']);
    assert.deepEqual(scanner.cursorState().unreadable_by_code, { ERRNO_11: 1 });

    const ingester = new CodexMemoryAdapter({ root: codexRoot });
    await ingest.runOnce([ingester]);
    const metadata = JSON.parse(brain.getCheckpoint('ingest:codex-memory').metadata);
    assert.equal(metadata.unreadable_total, 1);
    assert.deepEqual(metadata.unreadable_by_code, { ERRNO_11: 1 });
    assert.equal(metadata.memories_seen, 2);

    const reconciler = new CodexMemoryAdapter({ root: codexRoot });
    reconciler.loadCursor({ shas: { 'b-note.md': 'sha-b', 'gone-note.md': 'sha-gone' } });
    await reconciler.poll();
    const tombstoned = [];
    const result = await reconciler.reconcile({
      tombstone: async (source, sourceId) => { tombstoned.push(sourceId); return true; },
    });
    assert.ok(!tombstoned.includes('b-note.md'), 'the unreadable note is never a deletion');
    assert.ok(tombstoned.includes('gone-note.md'), 'a genuinely absent note is still deleted');
    assert.equal(result.tombstoned, 1);
  });

  it('source census: every raw read in adapters/*-memory.js is wrapped by a catch calling _noteUnreadable', () => {
    const adaptersDir = path.join(__dirname, '..', 'adapters');
    const files = fs.readdirSync(adaptersDir).filter((name) => name.endsWith('-memory.js')).sort();
    assert.deepEqual(files, ['claude-memory.js', 'codex-memory.js'], 'the native memory-file adapters are the two below');

    // A try { <call> ... } catch (...) { ... _noteUnreadable ... } — the required guard.
    const guarded = (source, callPattern) => new RegExp(
      `try\\s*\\{[\\s\\S]*?${callPattern}[\\s\\S]*?\\}\\s*catch\\s*\\([^)]*\\)\\s*\\{[\\s\\S]*?_noteUnreadable`,
    ).test(source);

    const claude = fs.readFileSync(path.join(adaptersDir, 'claude-memory.js'), 'utf8');
    assert.equal((claude.match(/fs\.readFileSync/g) || []).length, 1, 'claude-memory reads file contents in exactly one place');
    assert.match(claude, /_item\(file[\s\S]*?fs\.readFileSync/, 'that one read lives in _item()');
    assert.ok(guarded(claude, 'this\\._item\\('), 'claude-memory wraps its _item() call in a guarded try/catch');

    const codex = fs.readFileSync(path.join(adaptersDir, 'codex-memory.js'), 'utf8');
    assert.equal((codex.match(/fs\.readFileSync/g) || []).length, 1, 'codex-memory reads file contents in exactly one place');
    assert.ok(guarded(codex, 'fs\\.readFileSync'), 'codex-memory wraps its own read in a guarded try/catch');
  });
});
