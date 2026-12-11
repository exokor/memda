'use strict';

// Regression test for the auto-import hot loop: Claude Desktop sessions use a virtual
// path (`<src>#ctm-claude-desktop=<uuid>`) that is never a real JSONL file. Two bugs caused
// repeated failed transcript-store ingests on dead desktop sessions:
//   1. _ingestTranscriptStoreForParsedFile fs.statSync'd the virtual path → guaranteed ENOENT.
//   2. _conversationImportCandidates re-selected dead desktop sessions every tick forever
//      (linkedMissingCache stays true because an empty desktop session never writes a
//      canonical row projection).
// This test pins both fixes. Isolated temp DB (asserts getDbPath ⊂ tmpdir).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tempDb = require('../tests/helpers/temp-db');

let tmp;
let db;
let apiPrompts;
let desktop;
const saved = {};

test.before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-autoimport-skip-'));
  for (const k of ['HOME', 'CTM_DATA_DIR', 'MEMDA_DATA_DIR', 'MEMDA_SESSIONS_DIR']) {
    saved[k] = process.env[k];
  }
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_DATA_DIR = tmp;
  process.env.MEMDA_SESSIONS_DIR = path.join(tmp, 'memda-sessions');

  db = require('../db');
  apiPrompts = require('../api-prompts');
  desktop = require('../lib/claude-desktop-sessions');
  tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: db });
  assert.ok(db.getDbPath().startsWith(tmp), `expected isolated DB, got ${db.getDbPath()}`);
});

test.after(() => {
  try { db.closeDb && db.closeDb(); } catch {}
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test('Part 1: _ingestTranscriptStoreForParsedFile skips virtual desktop paths without statSync', async () => {
  const src = path.join(tmp, 'desktop-cache-file');
  fs.writeFileSync(src, 'leveldb-ish bytes');
  const virtualPath = `${src}#ctm-claude-desktop=dead1`;
  assert.ok(desktop.isVirtualSessionPath(virtualPath), 'precondition: path is virtual');

  // Spy on fs.statSync to prove the function returns BEFORE touching the (virtual) path.
  const realStatSync = fs.statSync;
  const statCalls = [];
  fs.statSync = (p, ...rest) => { statCalls.push(String(p)); return realStatSync(p, ...rest); };
  try {
    const result = await apiPrompts._ingestTranscriptStoreForParsedFile(virtualPath, { sessionId: 'dead1', fileSize: 0 });
    assert.strictEqual(result, null, 'virtual desktop ingest returns null');
    assert.ok(!statCalls.some((p) => p.includes('#ctm-claude-desktop=')),
      `must not statSync the virtual path; saw: ${statCalls.join(', ')}`);
  } finally {
    fs.statSync = realStatSync;
  }
});

test('Part 2: a dead (empty) desktop session is NOT re-candidated; a healthy one IS', async () => {
  const src = path.join(tmp, 'desktop-src');
  fs.writeFileSync(src, 'x'); // sourcePathForStat must resolve to a real file
  const virtualPath = `${src}#ctm-claude-desktop=dead1`;

  // Seed a linked agent_sessions row with no canonical projection -> linkedMissingCache.
  db.upsertSession('dead1', { agentSessionId: 'dead1', provider: 'claude-desktop', cwd: tmp });

  const allFiles = [{ filePath: virtualPath, projectPath: '', projectEntry: 'claude-desktop', sessionId: 'dead1' }];

  const realGetMessages = desktop.getMessages;
  try {
    // Dead/empty desktop session → must be skipped (the hot-loop fix).
    desktop.getMessages = () => [];
    const deadCandidates = await apiPrompts._conversationImportCandidates(allFiles, 0);
    assert.ok(!deadCandidates.some((c) => c.sessionId === 'dead1'),
      'empty desktop session must not be re-candidated');

    // Healthy desktop session (messages present) → still imported (precision check).
    desktop.getMessages = () => [{ role: 'user', text: 'hello there' }];
    const liveCandidates = await apiPrompts._conversationImportCandidates(allFiles, 0);
    assert.ok(liveCandidates.some((c) => c.sessionId === 'dead1'),
      'desktop session with messages must still be a candidate');
  } finally {
    desktop.getMessages = realGetMessages;
  }
});
