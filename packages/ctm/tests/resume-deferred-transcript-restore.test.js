'use strict';
// (deferred Claude tab whose transcript is only `<id>.jsonl.bak` + manifest-owned).
//
// The bug: a deferred tab's `agent_sessions.jsonl_path` names the `.bak` twin, the live
// `<id>.jsonl` is missing, and `source_archive_manifest` holds an `archived` row for the LIVE path.
// Every wake died at the deferred transcript step: the guarded `.bak` copy is refused (a
// manifest-owned live path is never blind-copied) and the launch was latched
// `TranscriptRestoreFailed` forever.
//
// (a) lib/resume-rung-enrich.js#restoreDeferredTranscript falls through to the archive ladder for the
//     LIVE path, so the transcript comes back and the launch continues.
// (b) the resume ladder is asked about the LIVE path (lib/api/resume-from-store.js#_ladderInput) and
//     lib/resume-rung-probes.js#resolveRungWithHandles does NOT recover a `.bak` twin the manifest
//     owns, so the rung for that state is `restore`, not `native`.
//
// The session-side outcome (`_wakeFailure`, `_lastRestoreSkip`) is stamped by the callers
// (server/parts/55-set-deferred.js#_restoreDeferredTranscriptForLaunch and
// server/parts/54-start-deferred.js's `recordLifecycle._noteWakeRevert`), never by
// `restoreDeferredTranscript` itself; the failure branch asserted below is the input those callers use.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');

const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { restoreDeferredTranscript, claudeResumeTargetPath } = require('../lib/resume-rung-enrich');
const { resolveRungWithHandles } = require('../lib/resume-rung-probes');
const api = require('../lib/api/resume-from-store');

const TURN = `${JSON.stringify({ type: 'user', message: { content: 'hi' } })}\n`;
const MANIFEST_DDL = `CREATE TABLE source_archive_manifest (source_path TEXT PRIMARY KEY, provider TEXT, member_kind TEXT, unit_id TEXT,
  ctm_session_id TEXT, state TEXT, size_bytes INTEGER, sha256 TEXT, source_mtime_ms INTEGER, source_dev TEXT, source_ino TEXT,
  pin_path TEXT, archive_path TEXT, archive_bytes INTEGER, archive_sha256 TEXT, frames_json TEXT, trash_path TEXT,
  last_verified_at_ms INTEGER, state_changed_at_ms INTEGER, last_error TEXT)`;

describe('claudeResumeTargetPath', () => {
  it('moves a `.bak` twin to its live path and leaves every other path alone', () => {
    assert.equal(claudeResumeTargetPath('/p/s.jsonl.bak'), '/p/s.jsonl');
    assert.equal(claudeResumeTargetPath('/p/s.jsonl'), '/p/s.jsonl');
    assert.equal(claudeResumeTargetPath('  /p/s.jsonl.bak  '), '/p/s.jsonl');
    assert.equal(claudeResumeTargetPath('/p/s.jsonl.bak.bak'), '/p/s.jsonl.bak.bak', 'only a `.jsonl.bak` tail is moved');
    assert.equal(claudeResumeTargetPath('/p/rollout-1.jsonl'), '/p/rollout-1.jsonl');
    assert.equal(claudeResumeTargetPath(''), '');
    assert.equal(claudeResumeTargetPath(null), '');
    assert.equal(claudeResumeTargetPath(undefined), '');
  });
});

describe('(a) the deferred transcript step restores the LIVE path from the archive', () => {
  it('a refused `.bak` copy (manifest-owned live path) falls through to the archive restore', async () => {
    const livePath = path.join(path.sep, 'p', 'agent-1.jsonl');
    const calls = [];
    const result = await restoreDeferredTranscript({
      bakPath: `${livePath}.bak`,
      ctmSessionId: 'ctm-1', agentSessionId: 'agent-1', agentType: 'claude', report: () => {},
      prepareRestoreBackups: async (candidates) => {
        calls.push(['prepare', candidates[0]]);
        return [{ ...candidates[0], eligible: true, reason: 'eligible' }];
      },
      // The manifest owns the live path, so the guarded copy refuses.
      applyRestoreBak: async (decision) => { calls.push(['apply', decision]); return { restored: false, reason: 'manifest_owned' }; },
      resolveRung: async (input) => { calls.push(['rung', input]); return { rung: 'restore' }; },
      restore: async (input) => { calls.push(['restore', input]); return { restored: [{ path: livePath }], plain: [], failed: [], skipped: '' }; },
    });

    assert.equal(result.status, 'restored', 'the ladder put the live file back, so the launch continues');
    assert.equal(result.rung, 'restore');
    assert.deepEqual(calls[0][1], { livePath, bakPath: `${livePath}.bak` }, 'the guarded copy still names both twins');
    assert.equal(calls[1][1].livePath, livePath);
    assert.equal(calls[2][1].jsonlPath, livePath, 'the ladder evaluates the LIVE path');
    assert.equal(calls[3][1].sourcePath, livePath, 'the restore targets the LIVE path');
    assert.equal(calls[3][1].ctmSessionId, 'ctm-1');
    assert.equal(calls[3][1].provider, 'claude');
  });

  it('a successful `.bak` copy keeps today’s behaviour (no ladder, no replan)', async () => {
    const result = await restoreDeferredTranscript({
      bakPath: '/p/agent-1.jsonl.bak',
      ctmSessionId: 'ctm-1', agentType: 'claude', report: () => {},
      prepareRestoreBackups: async ([candidate]) => [{ ...candidate, eligible: true }],
      applyRestoreBak: async () => ({ restored: true, reason: 'restored_missing' }),
      resolveRung: async () => assert.fail('the ladder is not consulted when the copy succeeded'),
      restore: async () => assert.fail('nothing is restored when the copy succeeded'),
    });
    assert.deepEqual(result, { status: 'copied', reason: '', rung: '' });
  });

  it('a decision that is not a refusal reason is not a failure (live_conversation, backup_empty)', async () => {
    for (const reason of ['live_conversation', 'backup_empty', 'missing_backup', 'invalid_candidate']) {
      const result = await restoreDeferredTranscript({
        bakPath: '/p/agent-1.jsonl.bak',
        ctmSessionId: 'ctm-1', agentType: 'claude', report: () => {},
        prepareRestoreBackups: async ([candidate]) => [{ ...candidate, eligible: false, reason }],
        applyRestoreBak: async () => assert.fail('an ineligible decision is never applied'),
        resolveRung: async () => assert.fail(`no ladder for ${reason}`),
        restore: async () => assert.fail(`no restore for ${reason}`),
      });
      assert.deepEqual(result, { status: 'copied', reason: '', rung: '' }, reason);
    }
  });

  it('when neither route works the failure carries the refusal AND the ladder reason for the caller', async () => {
    const result = await restoreDeferredTranscript({
      bakPath: '/p/agent-1.jsonl.bak',
      ctmSessionId: 'ctm-1', agentType: 'claude', report: () => {},
      prepareRestoreBackups: async ([candidate]) => [{ ...candidate, eligible: true }],
      applyRestoreBak: async () => ({ restored: false, reason: 'unavailable' }),
      resolveRung: async () => ({ rung: 'restore' }),
      restore: async () => ({ restored: [], plain: [], failed: [{ path: '/p/agent-1.jsonl', code: 'archive_missing' }], skipped: '' }),
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.rung, 'restore');
    assert.match(result.reason, /backup restore refused: unavailable/);
    assert.match(result.reason, /archive restore: archive_missing/);
  });

  it('a ladder that refuses the rung reports the rung, not a bare failure', async () => {
    const result = await restoreDeferredTranscript({
      bakPath: '/p/agent-1.jsonl.bak',
      ctmSessionId: 'ctm-1', agentType: 'claude', report: () => {},
      prepareRestoreBackups: async () => null,
      applyRestoreBak: async () => assert.fail('no decision'),
      resolveRung: async () => ({ rung: 'trash' }),
      restore: async () => assert.fail('only `restore` is restorable'),
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.rung, 'trash');
    assert.match(result.reason, /archive restore: trash/);
  });

  it('an unavailable manifest lookup is the same fall-through, not a dead end', async () => {
    const result = await restoreDeferredTranscript({
      bakPath: '/p/agent-1.jsonl.bak',
      ctmSessionId: 'ctm-1', agentType: 'claude', report: () => {},
      prepareRestoreBackups: async () => { throw Object.assign(new Error('Transcript metadata is unavailable'), { code: 'READ_POOL_UNAVAILABLE' }); },
      applyRestoreBak: async () => assert.fail('no decision to apply'),
      resolveRung: async () => ({ rung: 'restore' }),
      restore: async () => ({ restored: [{ path: '/p/agent-1.jsonl' }], plain: [], failed: [], skipped: '' }),
    });
    assert.equal(result.status, 'restored');
  });

  it('a restore that throws is a failure, never an unhandled rejection', async () => {
    const result = await restoreDeferredTranscript({
      bakPath: '/p/agent-1.jsonl.bak',
      ctmSessionId: 'ctm-1', agentType: 'claude', report: () => {},
      prepareRestoreBackups: async ([candidate]) => [{ ...candidate, eligible: true }],
      applyRestoreBak: async () => ({ restored: false, reason: 'manifest_owned' }),
      resolveRung: async () => ({ rung: 'restore' }),
      restore: async () => { throw Object.assign(new Error('guard down'), { code: 'CTM_READ_POOL_INACTIVE' }); },
    });
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /archive restore: guard down/);
  });
});

describe('(b) the rung for a `.bak` jsonl_path whose live file is manifest-owned', () => {
  let Database;
  const dbs = [];
  const dirs = [];
  before(() => { Database = loadSqliteDriver({ source: 'resume-deferred-restore-test' }); });
  after(() => {
    for (const db of dbs) { try { db.close(); } catch { /* expected: already closed */ } }
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deferred-restore-'));
    dirs.push(dir);
    const db = new Database(':memory:');
    dbs.push(db);
    ensureConversationStoreV2(db);
    db.exec(MANIFEST_DDL);
    return { dir, db, trashRoot: path.join(dir, 'trash') };
  }
  const manifest = (db, livePath, state) => db.prepare(
    `INSERT INTO source_archive_manifest (source_path, state, pin_path, state_changed_at_ms) VALUES (?, ?, '', 1)`)
    .run(livePath, state);

  it('GET resume-rung answers `restore` for the live path, never the `.bak`', async () => {
    const f = fixture();
    const live = path.join(f.dir, 's.jsonl');
    fs.writeFileSync(`${live}.bak`, TURN); // the only copy on this machine
    manifest(f.db, live, 'archived');
    const identity = {
      ctm: { id: 'ctm-1' }, primary_agent_session_id: 'agent-1',
      primaryAgent: { agent_session_id: 'agent-1', provider: 'claude', jsonl_path: `${live}.bak` },
    };
    const seen = [];
    const res = { status: 0, body: null };
    await api.handleResumeRung({ url: '/api/session/resume-rung?ctmSessionId=ctm-1' }, res, {
      db: { getSessionIdentity: () => identity },
      getDbPath: () => '/tmp/x.db',
      trashRoot: f.trashRoot,
      sendJsonResponse: (r, status, body) => { r.status = status; r.body = body; },
      resolveResumeRung: async (input) => {
        seen.push(input.jsonlPath);
        return resolveRungWithHandles(input, { baseDb: f.db, coreDb: null, trashRoot: f.trashRoot });
      },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, [live], 'the ladder is asked about the LIVE path, never the `.bak`');
    assert.equal(res.body.rung, 'restore');
    assert.equal(res.body.detail.plainExists, false, 'the `.bak` twin is not reported as the live file');
    assert.equal(res.body.detail.manifestState, 'archived');
  });

  it('every restorable manifest state restores; `hot`/`planned` still lets the twin answer native', async () => {
    // The ladder restores archived / original_trashed / cold (_RESTORE_STATES, lib/resume-from-store.js).
    for (const state of ['archived', 'original_trashed', 'cold']) {
      const f = fixture();
      const live = path.join(f.dir, 's.jsonl');
      fs.writeFileSync(`${live}.bak`, TURN);
      manifest(f.db, live, state);
      const r = await resolveRungWithHandles({ ctmSessionId: 'ctm-1', agentSessionId: 'agent-1', provider: 'claude', jsonlPath: `${live}.bak` },
        { baseDb: f.db, coreDb: null, trashRoot: f.trashRoot });
      assert.equal(r.rung, 'restore', state);
    }
    // `corrupt` blocks the `.bak` copy (BAK_COPY_BLOCKED_STATES) but is NOT a restorable rung, so the
    // twin must not answer `native` either: the ladder falls through to the store/fresh rungs.
    {
      const f = fixture();
      const live = path.join(f.dir, 's.jsonl');
      fs.writeFileSync(`${live}.bak`, TURN);
      manifest(f.db, live, 'corrupt');
      const r = await resolveRungWithHandles({ ctmSessionId: 'ctm-1', agentSessionId: 'agent-1', provider: 'claude', jsonlPath: `${live}.bak` },
        { baseDb: f.db, coreDb: null, trashRoot: f.trashRoot });
      assert.notEqual(r.rung, 'native', 'a corrupt live path is manifest-owned: the twin is not the resume source');
      assert.equal(r.rung, 'fresh');
    }
    for (const state of ['hot', 'planned']) {
      const f = fixture();
      const live = path.join(f.dir, 's.jsonl');
      fs.writeFileSync(`${live}.bak`, TURN);
      manifest(f.db, live, state);
      const r = await resolveRungWithHandles({ ctmSessionId: 'ctm-1', agentSessionId: 'agent-1', provider: 'claude', jsonlPath: `${live}.bak` },
        { baseDb: f.db, coreDb: null, trashRoot: f.trashRoot });
      assert.equal(r.rung, 'native', `${state}: the manifest does not own the live path, so the twin is still a resume source`);
    }
  });

  it('without a manifest row the `.bak` twin still recovers (the guard is not a blanket suppression)', async () => {
    const f = fixture();
    const live = path.join(f.dir, 's.jsonl');
    fs.writeFileSync(`${live}.bak`, TURN);
    const r = await resolveRungWithHandles({ ctmSessionId: 'ctm-1', agentSessionId: 'agent-1', provider: 'claude', jsonlPath: `${live}.bak` },
      { baseDb: f.db, coreDb: null, trashRoot: f.trashRoot });
    assert.equal(r.rung, 'native');
  });

  it('a live stub with a content-bearing `.bak` is `restore` once the manifest owns the live path', async () => {
    const f = fixture();
    const live = path.join(f.dir, 's.jsonl');
    fs.writeFileSync(live, `${JSON.stringify({ type: 'file-history-snapshot' })}\n`); // metadata-only stub (no user/assistant turn)
    fs.writeFileSync(`${live}.bak`, TURN);
    manifest(f.db, live, 'archived');
    const r = await resolveRungWithHandles({ ctmSessionId: 'ctm-1', agentSessionId: 'agent-1', provider: 'claude', jsonlPath: live },
      { baseDb: f.db, coreDb: null, trashRoot: f.trashRoot });
    assert.equal(r.rung, 'restore');
  });
});
