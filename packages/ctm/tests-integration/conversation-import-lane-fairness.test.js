'use strict';

// Regression test for the conversation-import LANE FAIRNESS fix.
//
// Before the fix, the importer was a single strict-priority queue drained ~1 item/slice. A steady
// supply of `cacheBehind` refreshes (priority 0, active sessions that already have a cache row)
// permanently starved a never-imported session (`linkedMissingCache`/`changedColdFile`, priority
// 2/5) — the "missing prompts" bug. The fix partitions candidates into a first-import lane
// and a refresh lane and RESERVES capacity for first-imports each slice.
//
// This test seeds several `cacheBehind` refresh candidates that sort AHEAD of one never-imported
// session, with maxImportedPerRun=1, and shows: with reservation OFF (legacy single-queue) the
// first-import is starved; with reservation ON the SAME session imports despite the refresh churn.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { importConversationFixture } = require('../tests/helpers/conversation-row-fixture');
const tempDb = require('../tests/helpers/temp-db');

let tmp;
const saved = {};
let api;
let db;
let projDir;

function claudeJsonl(id) {
  return [
    JSON.stringify({ type: 'user', message: { role: 'user', content: `hello ${id}` }, timestamp: '2026-06-06T10:00:00Z', uuid: `u-${id}` }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `hi ${id}` }] }, timestamp: '2026-06-06T10:00:01Z', parentUuid: `u-${id}`, uuid: `a-${id}` }),
  ].join('\n') + '\n';
}

// A `cacheBehind` refresh candidate: a real (larger) jsonl on disk + a cache row stamped with a
// TINY file_size, so effectiveSize > existingSize ⇒ cacheBehind (priority 0, refresh lane).
function seedRefresh(id) {
  fs.writeFileSync(path.join(projDir, `${id}.jsonl`), claudeJsonl(id));
  importConversationFixture(db, {
    session_id: id, project_path: '/tmp/p', messages: [{ role: 'user', text: 'x', timestamp: '2026-06-06T10:00:00Z' }],
    user_msg_count: 1, assistant_msg_count: 0, title: 'refresh', file_size: 1,
    model_provider: 'anthropic', model_id: 'gpt', import_parser_version: 1,
  });
}

// A first-import candidate: a real jsonl with NO cache row ⇒ changedColdFile (priority 5, first lane).
function seedFirstImport(id) {
  fs.writeFileSync(path.join(projDir, `${id}.jsonl`), claudeJsonl(id));
}

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lane-fair-')));
  for (const k of ['HOME', 'CTM_DATA_DIR', 'MEMDA_DATA_DIR', 'MEMDA_SESSIONS_DIR',
    'CTM_DUAL_WRITE_BLOB', 'CTM_CONVERSATION_DISCOVERY_TTL_MS', 'CTM_CONVERSATION_IMPORT_MAX_PER_RUN',
    'CTM_CONVERSATION_IMPORT_RESERVE_FIRST']) saved[k] = process.env[k];
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_DATA_DIR = tmp;
  process.env.MEMDA_SESSIONS_DIR = path.join(tmp, 'memda-sessions');
  process.env.CTM_DUAL_WRITE_BLOB = '1';
  // TTL=0 ⇒ discovery rebuilds every call, so each tick requalifies deterministically.
  process.env.CTM_CONVERSATION_DISCOVERY_TTL_MS = '0';
  // One import slot per slice — the contended condition where a single queue can only serve one lane.
  process.env.CTM_CONVERSATION_IMPORT_MAX_PER_RUN = '1';

  api = require('../api-prompts');
  db = require('../db');
  tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: db });
  const p = db.getDbPath();
  assert.ok(p && p.startsWith(tmp), `DB must be the isolated temp dir, got: ${p}`);

  projDir = path.join(tmp, '.claude', 'projects', '-tmp-proj');
  fs.mkdirSync(projDir, { recursive: true });
  // Several refresh candidates that sort AHEAD of the first-import (priority 0 < 5).
  for (const id of ['aaaaaaaa-0001', 'aaaaaaaa-0002', 'aaaaaaaa-0003']) seedRefresh(id);
  // One never-imported session.
  seedFirstImport('ffffffff-0001');
});

after(() => {
  try { db.closeDb(); } catch { /* ignore */ }
  for (const k of Object.keys(saved)) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('conversation-import lane fairness', () => {
  const FIRST = 'ffffffff-0001';

  it('with reservation OFF (legacy single queue) the first-import is starved by refresh churn', async () => {
    process.env.CTM_CONVERSATION_IMPORT_RESERVE_FIRST = '0';
    const r = await api.runIncrementalConversationImport({});
    assert.ok(r.scanned >= 1, 'something was processed');
    assert.equal(db.getSessionRowConversation(FIRST), undefined, 'first-import session NOT imported (starved) when reserveFirst=0');
  });

  it('with reservation ON the SAME first-import session imports despite refresh candidates sorting ahead', async () => {
    process.env.CTM_CONVERSATION_IMPORT_RESERVE_FIRST = '1';
    const r = await api.runIncrementalConversationImport({});
    assert.equal(r.imported, 1, 'exactly one import this slice (maxPerRun=1)');
    assert.deepEqual(r.importedSources, [FIRST],
      'sweep result names the imported source (drives the conversation-updated push)');
    assert.deepEqual(r.sourceIds, [FIRST],
      'sweep result exposes sourceIds for db-owner row-cursor publication');
    const row = db.getSessionRowConversation(FIRST);
    assert.ok(row, 'first-import session imported once a slot is reserved for the first-import lane');
    assert.ok((row.user_msg_count || 0) >= 1, 'real conversation written, not an empty row');
  });

  it('reserveFirst is a floor, not a cap: with no first-import backlog the refresh lane uses the budget', async () => {
    // The first-import backlog is now empty (imported above). A refresh candidate must still import.
    process.env.CTM_CONVERSATION_IMPORT_RESERVE_FIRST = '2';
    process.env.CTM_CONVERSATION_IMPORT_MAX_PER_RUN = '1';
    const before = db.getSessionRowConversation('aaaaaaaa-0001');
    const r = await api.runIncrementalConversationImport({});
    process.env.CTM_CONVERSATION_IMPORT_MAX_PER_RUN = '1';
    assert.ok(r.imported >= 1 || r.scanned >= 1, 'refresh lane still serviced when first-import lane is empty');
    // At least one refresh row advanced past its seeded file_size=1 (got re-imported).
    const grew = ['aaaaaaaa-0001', 'aaaaaaaa-0002', 'aaaaaaaa-0003']
      .map((id) => db.getSessionRowConversation(id))
      .some((row) => row && row.file_size > 1);
    assert.ok(grew, 'a refresh candidate was imported (file_size advanced) — reserve did not block refresh');
    void before;
  });
});
