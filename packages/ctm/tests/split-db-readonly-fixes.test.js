'use strict';

// Two pre-existing split-database bugs.
//  program_events lives only in core.db; the sender lookup must use the core handle.
//  The session-group store must never run DDL on a readonly handle.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const { createAutomatedSubmissionIndex, submissionTextHash } = require('../lib/automated-submission-index');
const { createSessionGroupStore } = require('../lib/storage/session-group-store');
const { annotateGroupRows, resetGroupStore } = require('../lib/session-group-stamp');

let dir;
const open = [];
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-split-ro-')); });
test.after(() => {
  for (const d of open) { try { d.close(); } catch { /* expected: already closed */ } }
  fs.rmSync(dir, { recursive: true, force: true });
});
function track(d) { open.push(d); return d; }

test('base without program_events + core with it resolves the pe-<n> sender label', () => {
  const base = track(new Database(path.join(dir, 'base.db')));
  const core = track(new Database(path.join(dir, 'core.db')));
  base.exec(`
    CREATE TABLE ctm_remote_submissions (message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, result_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE ctm_remote_submission_text (message_id TEXT PRIMARY KEY, text TEXT NOT NULL, created_at INTEGER NOT NULL);`);
  core.exec('CREATE TABLE program_events (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload_json TEXT NOT NULL);');
  core.prepare('INSERT INTO program_events (id, kind, payload_json) VALUES (7, ?, ?)').run('lane_status', JSON.stringify({ slug: 'tl-fixture' }));
  base.prepare('INSERT INTO ctm_remote_submissions VALUES (?,?,?,?,?)').run('pe-7', 's1', JSON.stringify({ source: 'program-events' }), 1000, 1000);
  base.prepare('INSERT INTO ctm_remote_submission_text VALUES (?,?,?)').run('pe-7', 'hello fixture', 1000);

  const withCore = createAutomatedSubmissionIndex({ getDb: () => base, getCoreDb: () => core });
  assert.equal(withCore.match('s1', 'hello fixture').sender, 'lane tl-fixture');

  // The bug: without a core handle the lookup hits the base file and degrades to the source label.
  const stderr = process.stderr.write;
  let warned = '';
  process.stderr.write = (c) => { warned += c; return true; };
  try {
    const baseOnly = createAutomatedSubmissionIndex({ getDb: () => base });
    assert.notEqual(baseOnly.match('s1', 'hello fixture').sender, 'lane tl-fixture');
  } finally { process.stderr.write = stderr; }
  assert.match(warned, /no such table: program_events/);
  assert.equal(typeof submissionTextHash, 'function');
});

test('readonly connection without session_groups -> unstamped rows, no readonly warning, no DDL', () => {
  const file = path.join(dir, 'ro.db');
  const w = new Database(file); w.exec('CREATE TABLE other (x)'); w.close();
  const ro = track(new Database(file, { readonly: true, fileMustExist: true }));
  ro.pragma('query_only = ON');
  const warnings = [];
  const warn = console.warn;
  console.warn = (...a) => warnings.push(a.join(' '));
  try {
    resetGroupStore();
    const store = createSessionGroupStore({ getCoreDb: () => ro });
    assert.equal(store.memberIndex().size, 0);
    const rows = annotateGroupRows([{ id: 'a' }], { store, localInstanceId: 'inst' });
    assert.equal(rows[0].group, undefined);
  } finally { console.warn = warn; }
  assert.deepEqual(warnings.filter((m) => /readonly database/i.test(m)), []);
  assert.equal(ro.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='session_groups'").get().n, 0);
});

test('readonly handle WITH the tables still stamps membership', () => {
  const file = path.join(dir, 'ro2.db');
  const w = new Database(file);
  const store0 = createSessionGroupStore({ getCoreDb: () => w, instanceId: 'inst' });
  void store0; // rows are seeded directly below
  require('../lib/migrations/v74-session-groups').ensureSessionGroups(w);
  w.prepare('INSERT INTO session_groups (id,name,name_hlc,pinned,pinned_hlc,deleted,deleted_hlc,created_at,created_by) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('g1', 'G', '0001', 0, '0001', 0, '', 'x', 'inst');
  w.prepare('INSERT INTO session_group_members (machine, ctm_session_id, group_id, position, hlc) VALUES (?,?,?,?,?)').run('inst', 'a', 'g1', 0, '0001');
  w.close();
  const ro = track(new Database(file, { readonly: true }));
  const store = createSessionGroupStore({ getCoreDb: () => ro });
  const rows = annotateGroupRows([{ id: 'a' }, { id: 'b' }], { store, localInstanceId: 'inst' });
  assert.equal(rows[0].group.id, 'g1');
  assert.equal(rows[1].group, undefined);
});

test('writable path still creates the tables once', () => {
  const w = track(new Database(path.join(dir, 'rw.db')));
  const store = createSessionGroupStore({ getCoreDb: () => w, instanceId: 'inst' });
  assert.equal(store.memberIndex().size, 0);
  store.memberIndex();
  assert.equal(w.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='session_groups'").get().n, 1);
});

test('routed proxy exec on a readonly connection throws a typed error', () => {
  const S = require('../workers/read-pool-worker/state');
  for (const k of ['_roDomainDbs', '_roOwnerCoreDbs']) if (!S[k]) S[k] = new Map();
  const parse = require('../workers/read-pool-worker/parts/02-parse-json');
  const file = path.join(dir, 'proxy.db');
  const w = new Database(file); w.exec('CREATE TABLE t (x)'); w.close();
  const proxy = parse._readonlyRoutedDb(file);
  assert.throws(() => proxy.exec('CREATE TABLE IF NOT EXISTS session_groups (id TEXT)'), (e) => e.code === 'CTM_READONLY_HANDLE');
  assert.equal(proxy.readonly, true);
  assert.equal(proxy.prepare('SELECT COUNT(*) n FROM t').get().n, 0);
  if (S._roDb) S._roDb.close();
});
