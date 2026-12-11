'use strict';

// The four
// title_mirror_* columns on ctm_sessions plus db.js's setSessionTitleMirror/
// getSessionTitleMirror accessors, and their exposure through the sessions-list row
// builder (_mergeCtmAgent, reached here via the exported resolveSession()).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

let tmp, db;
const saved = {};

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-title-mirror-')));
  for (const k of ['HOME', 'CTM_DATA_DIR', 'MEMDA_DATA_DIR']) saved[k] = process.env[k];
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_DATA_DIR = tmp;
  db = require('../db');
  db.initDb(path.join(tmp, 'task-manager.db'));
  assert.ok(db.getDbPath().startsWith(tmp), `isolated DB required, got ${db.getDbPath()}`);
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  for (const k of Object.keys(saved)) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

function columnNames() {
  return db.dbFor('ctm_sessions').prepare('PRAGMA table_info(ctm_sessions)').all().map((c) => c.name);
}

describe('v24 migration columns', () => {
  it('the four title_mirror_* columns exist on ctm_sessions after initDb', () => {
    const cols = columnNames();
    for (const col of ['title_mirror_state', 'title_mirror_error', 'title_mirror_value', 'title_mirror_at']) {
      assert.ok(cols.includes(col), `expected column ${col}, got ${cols.join(', ')}`);
    }
  });

  it('re-running the migration function against the live handle is a no-op', () => {
    const { migrateToV24 } = require('../lib/migrations/v24-session-title-mirror');
    const before = columnNames().slice().sort();
    let advancedTo = null;
    assert.doesNotThrow(() => {
      migrateToV24({
        getDb: () => db.dbFor('ctm_sessions'),
        setSchemaVersion: (v) => { advancedTo = v; },
        log: { log() {} },
      });
    });
    assert.strictEqual(advancedTo, 24);
    assert.deepStrictEqual(columnNames().slice().sort(), before, 'columns unchanged on re-run');
  });
});

describe('setSessionTitleMirror / getSessionTitleMirror', () => {
  it('round-trips state/error/value/at plus title/userRenamed', () => {
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, title, user_renamed) VALUES ('cs-mirror-1', 'My Session', 1)"
    ).run();

    db.setSessionTitleMirror('cs-mirror-1', {
      state: 'mirrored',
      error: '',
      value: 'My Session',
      at: '2026-09-14T00:00:00.000Z',
    });

    const got = db.getSessionTitleMirror('cs-mirror-1');
    // The reader carries `titleSource` beside `userRenamed` — the mirror gate ranks on
    // the stored SOURCE, so a rank-40 program row mirrors without the legacy flag. Unset here → ''.
    assert.deepStrictEqual(got, {
      state: 'mirrored',
      error: '',
      value: 'My Session',
      at: '2026-09-14T00:00:00.000Z',
      title: 'My Session',
      userRenamed: true,
      titleSource: '',
    });
  });

  it('accepts unsupported/failed states with an error message', () => {
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, title, user_renamed) VALUES ('cs-mirror-2', 'Other', 0)"
    ).run();

    db.setSessionTitleMirror('cs-mirror-2', { state: 'failed', error: 'boom', at: '2026-09-14T00:00:01.000Z' });
    let got = db.getSessionTitleMirror('cs-mirror-2');
    assert.strictEqual(got.state, 'failed');
    assert.strictEqual(got.error, 'boom');
    assert.strictEqual(got.value, '');

    db.setSessionTitleMirror('cs-mirror-2', { state: 'unsupported', at: '2026-09-14T00:00:02.000Z' });
    got = db.getSessionTitleMirror('cs-mirror-2');
    assert.strictEqual(got.state, 'unsupported');
  });

  it('throws TypeError on an invalid state and does not touch the row', () => {
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, title, user_renamed) VALUES ('cs-mirror-3', 'Untouched', 0)"
    ).run();
    assert.throws(() => db.setSessionTitleMirror('cs-mirror-3', { state: 'bogus' }), TypeError);
    assert.deepStrictEqual(db.getSessionTitleMirror('cs-mirror-3'), {
      state: '', error: '', value: '', at: '', title: 'Untouched', userRenamed: false, titleSource: '',
    });
  });

  it('setSessionTitleMirror on an unknown id does not throw and creates no stub row', () => {
    const before = db.dbFor('ctm_sessions').prepare('SELECT COUNT(*) n FROM ctm_sessions').get().n;
    assert.doesNotThrow(() => db.setSessionTitleMirror('does-not-exist', { state: 'mirrored' }));
    const after = db.dbFor('ctm_sessions').prepare('SELECT COUNT(*) n FROM ctm_sessions').get().n;
    assert.strictEqual(after, before, 'no stub row created');
  });

  it('getSessionTitleMirror on an unknown id returns null without throwing', () => {
    assert.strictEqual(db.getSessionTitleMirror('does-not-exist'), null);
  });
});

describe('sessions-list row builder exposes titleMirror', () => {
  it('resolveSession returns titleMirror {state,error,value,at} for a seeded row', () => {
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, title, user_renamed) VALUES ('cs-mirror-row', 'Row Title', 0)"
    ).run();
    db.setSessionTitleMirror('cs-mirror-row', { state: 'mirrored', value: 'Row Title', at: '2026-09-14T00:00:03.000Z' });

    const row = db.resolveSession('cs-mirror-row');
    assert.ok(row, 'resolveSession found the row');
    assert.deepStrictEqual(row.titleMirror, {
      state: 'mirrored', error: '', value: 'Row Title', at: '2026-09-14T00:00:03.000Z',
    });
  });

  it('a row with no mirror history exposes an empty-but-present titleMirror object', () => {
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, title, user_renamed) VALUES ('cs-mirror-none', 'No Mirror Yet', 0)"
    ).run();
    const row = db.resolveSession('cs-mirror-none');
    assert.deepStrictEqual(row.titleMirror, { state: '', error: '', value: '', at: '' });
  });
});

// The reason now travels with the outcome — db.setSessionTitleMirror
// composes `title_mirror_error = reason + (error ? ': ' + error : '')`, so an `unsupported`
// row can never sit there with an empty error and no recorded cause.
describe('mirror outcomes persist a reason', () => {
  const { mirrorSessionTitle } = require('../lib/session-title-mirror');
  const mirrorRow = (id) => db.dbFor('ctm_sessions')
    .prepare('SELECT title_mirror_state, title_mirror_error, title_mirror_value FROM ctm_sessions WHERE id = ?')
    .get(id);

  it('unsupported/no_provider_id persists its reason in title_mirror_error', async () => {
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, provider, title, user_renamed) VALUES ('cs-d12-nopid', 'codex', 'Named', 1)"
    ).run();

    const outcome = await mirrorSessionTitle({ db, sessionId: 'cs-d12-nopid' });

    assert.strictEqual(outcome.state, 'unsupported');
    assert.strictEqual(outcome.reason, 'no_provider_id');
    const row = mirrorRow('cs-d12-nopid');
    assert.strictEqual(row.title_mirror_state, 'unsupported');
    assert.ok(row.title_mirror_error.startsWith('no_provider_id'), `got ${row.title_mirror_error}`);
  });

  it('failed + adapter error persists "adapter_failed: <message>"', async () => {
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, provider, title, user_renamed) VALUES ('cs-d12-fail', 'codex', 'Named', 1)"
    ).run();
    db.dbFor('agent_sessions').prepare(
      "INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, provider_resume_id) VALUES ('cs-d12-fail-agent', 'cs-d12-fail', 'codex', 'tid-d12')"
    ).run();

    const outcome = await mirrorSessionTitle({
      db,
      sessionId: 'cs-d12-fail',
      force: true,
      adapters: { codex: { setCodexThreadName: async () => ({ state: 'failed', error: 'boom' }) } },
    });

    assert.strictEqual(outcome.state, 'failed');
    assert.strictEqual(outcome.reason, 'adapter_failed');
    assert.strictEqual(mirrorRow('cs-d12-fail').title_mirror_error, 'adapter_failed: boom');
  });
});
