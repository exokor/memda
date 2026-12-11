'use strict';

/*
 * resume-rung.test.js -- the resume rung for a session whose transcript may be gone.
 * The pure ladder, its probes over a real filesystem and an in-memory store, the
 * launch-path enrichment, the preflight fields and the two HTTP handlers.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');

const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { rebuildTurnIndexForSessions } = require('../lib/conversation-turn-index');
const { resolveResumeRung } = require('../lib/resume-from-store');
const { resolveRungWithHandles } = require('../lib/resume-rung-probes');
const { enrichMissingTranscriptFailure } = require('../lib/resume-rung-enrich');
const { validateResumeTarget, withResumeRung, _removedTranscriptSentence } = require('../lib/resume-preflight');
const api = require('../lib/api/resume-from-store');
const { READ_POOL_OPS } = require('../lib/read-pool-op-registry');

const GIB = 1024 * 1024 * 1024;
const COVERAGE = { turnsTotal: 4, turnsIncluded: 3, storeComplete: 'yes' };

// Probes answering "nothing anywhere"; each test overrides the facts it is about.
function probes(facts = {}) {
  return {
    statPlain: () => facts.plain || { exists: false, size: 0, hasTurn: false },
    manifestState: () => facts.manifest || null,
    trashEntry: () => facts.trash || null,
    storeHasHuman: () => facts.store === true,
    isLegacyCodexRollout: () => facts.legacy === true,
    coverage: () => COVERAGE,
  };
}
const INPUT = { ctmSessionId: 'ctm-1', agentSessionId: 'agent-1', provider: 'claude', jsonlPath: '/p/agent-1.jsonl' };
const PLAIN = { exists: true, size: 10, hasTurn: true };
const TRASH = { trashPath: '/t/agent-1.jsonl', originalPath: '/p/agent-1.jsonl' };

describe('resolveResumeRung: the ladder', () => {
  it('one fixture per rung', () => {
    assert.equal(resolveResumeRung(INPUT, probes({ plain: PLAIN })).rung, 'native');
    assert.equal(resolveResumeRung(INPUT, probes({ manifest: 'archived' })).rung, 'restore');
    assert.equal(resolveResumeRung(INPUT, probes({ trash: TRASH })).rung, 'trash');
    assert.equal(resolveResumeRung(INPUT, probes({ store: true })).rung, 'store');
    assert.equal(resolveResumeRung(INPUT, probes({})).rung, 'fresh');
  });

  it('the three archive states restore; a row in a state no code writes any more restores nothing', () => {
    for (const state of ['archived', 'original_trashed', 'cold']) {
      assert.equal(resolveResumeRung(INPUT, probes({ manifest: state })).rung, 'restore');
    }
    assert.equal(resolveResumeRung(INPUT, probes({ manifest: 'pinned', store: true })).rung, 'store');
    assert.equal(resolveResumeRung(INPUT, probes({ manifest: 'lost' })).rung, 'fresh');
  });

  it('order: a plain file with a turn beats every other copy; manifest beats trash; trash beats the store', () => {
    const everything = { plain: PLAIN, manifest: 'archived', trash: TRASH, store: true };
    assert.equal(resolveResumeRung(INPUT, probes(everything)).rung, 'native');
    assert.equal(resolveResumeRung(INPUT, probes({ ...everything, plain: null })).rung, 'restore');
    assert.equal(resolveResumeRung(INPUT, probes({ ...everything, plain: null, manifest: 'survivor' })).rung, 'trash', 'a legacy survivor row is not a rung: the next copy answers');
    assert.equal(resolveResumeRung(INPUT, probes({ ...everything, plain: null, manifest: null })).rung, 'trash');
    assert.equal(resolveResumeRung(INPUT, probes({ ...everything, plain: null, manifest: null, trash: null })).rung, 'store');
  });

  it('the ladder never answers survivor, whatever the manifest state, the trash and the store hold', () => {
    const states = [null, 'planned', 'pinned', 'survivor', 'lost', 'archived', 'original_trashed', 'cold', 'hot', 'corrupt'];
    for (const manifest of states) {
      for (const trash of [null, TRASH]) {
        for (const store of [false, true]) {
          for (const plain of [null, PLAIN]) {
            const rung = resolveResumeRung(INPUT, probes({ manifest, trash, store, plain })).rung;
            assert.notEqual(rung, 'survivor', JSON.stringify({ manifest, trash: !!trash, store, plain: !!plain }));
            assert.ok(['native', 'restore', 'trash', 'store', 'fresh'].includes(rung), rung);
          }
        }
      }
    }
  });

  it('a plain file without a turn is not native', () => {
    const stub = { exists: true, size: 40, hasTurn: false };
    assert.equal(resolveResumeRung(INPUT, probes({ plain: stub, store: true })).rung, 'store');
  });

  it('coverage accompanies every rung that can seed a resume and nothing else', () => {
    assert.deepEqual(resolveResumeRung(INPUT, probes({ manifest: 'archived' })).coverage, COVERAGE);
    assert.deepEqual(resolveResumeRung(INPUT, probes({ trash: TRASH })).coverage, COVERAGE);
    assert.deepEqual(resolveResumeRung(INPUT, probes({ store: true })).coverage, COVERAGE);
    assert.equal(resolveResumeRung(INPUT, probes({ plain: PLAIN })).coverage, null);
    assert.equal(resolveResumeRung(INPUT, probes({})).coverage, null);
  });

  it('the trash rung names where the copy is', () => {
    assert.equal(resolveResumeRung(INPUT, probes({ trash: TRASH })).detail.trashPath, TRASH.trashPath);
  });
});

describe('resolveResumeRung: offerStoreFirst', () => {
  const codex = { ...INPUT, provider: 'codex', jsonlPath: '/c/rollout-1.jsonl' };
  it('a legacy Codex rollout of 2 GiB offers the store first, with coverage', () => {
    const r = resolveResumeRung(codex, probes({ plain: { exists: true, size: 2 * GIB, hasTurn: true }, legacy: true }));
    assert.equal(r.offerStoreFirst, true);
    assert.equal(r.rung, 'native');
    assert.deepEqual(r.coverage, COVERAGE);
  });
  it('a paginated Codex thread of the same size does not', () => {
    const r = resolveResumeRung(codex, probes({ plain: { exists: true, size: 3 * GIB, hasTurn: true }, legacy: false }));
    assert.equal(r.offerStoreFirst, false);
  });
  it('a legacy rollout just under 2 GiB does not', () => {
    const r = resolveResumeRung(codex, probes({ plain: { exists: true, size: 2 * GIB - 1, hasTurn: true }, legacy: true }));
    assert.equal(r.offerStoreFirst, false);
  });
  it('Claude at 3 GiB does not', () => {
    const r = resolveResumeRung(INPUT, probes({ plain: { exists: true, size: 3 * GIB, hasTurn: true }, legacy: true }));
    assert.equal(r.offerStoreFirst, false);
  });
});

describe('resolveRungWithHandles: real probes', () => {
  let Database;
  const dbs = [];
  const dirs = [];
  before(() => { Database = loadSqliteDriver({ source: 'resume-rung-test' }); });
  after(() => {
    for (const d of dbs) { try { d.close(); } catch { /* expected: already closed */ } }
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-rung-'));
    dirs.push(dir);
    const db = new Database(':memory:');
    dbs.push(db);
    ensureConversationStoreV2(db);
    db.exec(`CREATE TABLE source_archive_manifest (source_path TEXT PRIMARY KEY, provider TEXT, member_kind TEXT, unit_id TEXT,
      ctm_session_id TEXT, state TEXT, size_bytes INTEGER, sha256 TEXT, source_mtime_ms INTEGER, source_dev TEXT, source_ino TEXT,
      pin_path TEXT, archive_path TEXT, archive_bytes INTEGER, archive_sha256 TEXT, frames_json TEXT, trash_path TEXT,
      last_verified_at_ms INTEGER, state_changed_at_ms INTEGER, last_error TEXT)`);
    return { dir, db, trashRoot: path.join(dir, 'trash') };
  }
  const manifest = (db, row) => db.prepare(`INSERT INTO source_archive_manifest (source_path, state, pin_path, state_changed_at_ms)
    VALUES (?, ?, ?, 1)`).run(row.path, row.state, row.pin || '');

  it('native: a transcript with a turn', async () => {
    const f = fixture();
    const file = path.join(f.dir, 'a.jsonl');
    fs.writeFileSync(file, `${JSON.stringify({ type: 'user', message: { content: 'hi' } })}\n`);
    const r = await resolveRungWithHandles({ ...INPUT, jsonlPath: file }, { baseDb: f.db, coreDb: null, trashRoot: f.trashRoot });
    assert.equal(r.rung, 'native');
  });

  it('restore: a manifest row says archived', async () => {
    const f = fixture();
    const file = path.join(f.dir, 'gone.jsonl');
    manifest(f.db, { path: file, state: 'archived' });
    const r = await resolveRungWithHandles({ ...INPUT, jsonlPath: file }, { baseDb: f.db, coreDb: null, trashRoot: f.trashRoot });
    assert.equal(r.rung, 'restore');
  });

  it('a legacy pinned or survivor row whose pin file exists is no rung: the answer is fresh with nothing stored', async () => {
    const f = fixture();
    for (const state of ['pinned', 'survivor']) {
      const file = path.join(f.dir, `gone-${state}.jsonl`);
      const pin = path.join(f.dir, `pin-${state}.jsonl`);
      fs.writeFileSync(pin, 'x');
      manifest(f.db, { path: file, state, pin });
      const r = await resolveRungWithHandles({ ...INPUT, jsonlPath: file }, { baseDb: f.db, coreDb: null, trashRoot: f.trashRoot });
      assert.notEqual(r.rung, 'survivor');
      assert.equal(r.rung, 'fresh');
    }
  });

  it('trash: the transcript trash lists the file', async () => {
    const f = fixture();
    const file = path.join(f.dir, 'trashed.jsonl');
    const dir = path.join(f.trashRoot, '20260101T000000');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
      trashedAt: 'x', entries: [{ originalPath: file, trashPath: path.join(dir, 'trashed.jsonl') }],
    }));
    const r = await resolveRungWithHandles({ ...INPUT, jsonlPath: file }, { baseDb: f.db, coreDb: null, trashRoot: f.trashRoot });
    assert.equal(r.rung, 'trash');
    assert.equal(r.detail.trashPath, path.join(dir, 'trashed.jsonl'));
  });

  it('store: a human prompt in the store, with the builder coverage', async () => {
    const f = fixture();
    const ins = f.db.prepare(`INSERT INTO conversation_text_items_v2
      (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, created_at_ms) VALUES (?,?,?,?,?,?,?,?,?)`);
    const place = f.db.prepare('INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible) VALUES (?,?,?,1)');
    [['user_prompt', 'human', 'Plan a rider app'], ['assistant_final', '', 'Here is the plan']].forEach(([kind, prov, text], i) => {
      ins.run(`k${i}`, 'ctm-1', 't1', kind, text, Buffer.from(`k${i}`), prov, 'claude', 1_700_000_000_000 + i);
      place.run('ctm-1', `k${i}`, String(i + 1).padStart(8, '0'));
    });
    rebuildTurnIndexForSessions(f.db, ['ctm-1']);
    const r = await resolveRungWithHandles({ ...INPUT, jsonlPath: path.join(f.dir, 'none.jsonl') }, { baseDb: f.db, coreDb: null, trashRoot: f.trashRoot });
    assert.equal(r.rung, 'store');
    assert.equal(r.coverage.turnsIncluded, 1);
    assert.ok(r.detail.storeTurns.human >= 1, 'the store rung counts its human turn');
    assert.ok(r.detail.storeTurns.total >= r.detail.storeTurns.human);
    assert.strictEqual(r.detail.storeTurns.known, true);
    // The contract-4 page envelope names the same human-turn count.
    const page = require('../lib/conversation-page-v4').buildConversationPageV4(f.db, { sessionId: 'ctm-1' });
    assert.ok(Number.isInteger(page.humanTurns) && page.humanTurns >= 1, 'envelope humanTurns');
    assert.equal(page.humanTurns, r.detail.storeTurns.human);
  });

  it('fresh: nothing anywhere, and a Codex rollout with content is native', async () => {
    const f = fixture();
    const missing = await resolveRungWithHandles({ ...INPUT, jsonlPath: path.join(f.dir, 'none.jsonl') }, { baseDb: f.db, coreDb: null, trashRoot: f.trashRoot });
    assert.equal(missing.rung, 'fresh');
    assert.deepEqual(missing.detail.storeTurns, { human: 0, total: 0, known: true }, 'an empty store counts zero, known, on the fresh rung');
    const rollout = path.join(f.dir, 'rollout-2026-01-01T00-00-00-abc.jsonl');
    fs.writeFileSync(rollout, '{"type":"session_meta"}\n');
    const native = await resolveRungWithHandles({ ...INPUT, provider: 'codex', jsonlPath: rollout }, { baseDb: f.db, coreDb: null, trashRoot: f.trashRoot });
    assert.equal(native.rung, 'native');
    assert.equal(native.offerStoreFirst, false);
    assert.deepEqual(native.detail.storeTurns, { human: 0, total: 0, known: true }, 'every rung carries storeTurns');
  });

  it('a database without the turn index table counts zero instead of failing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-rung-'));
    dirs.push(dir);
    const db = new Database(':memory:');
    dbs.push(db);
    db.exec(`CREATE TABLE source_archive_manifest (source_path TEXT PRIMARY KEY, state TEXT, pin_path TEXT)`);
    const r = await resolveRungWithHandles({ ...INPUT, jsonlPath: path.join(dir, 'none.jsonl') }, { baseDb: db, coreDb: null, trashRoot: path.join(dir, 'trash') });
    assert.deepEqual(r.detail.storeTurns, { human: 0, total: 0, known: false }, 'a missing table is an unknown count, not an empty store');
  });
});

describe('launch-path enrichment and preflight fields', () => {
  const failure = { ok: false, code: 'missing_claude_transcript', resumeId: 'agent-1', storedPath: '/p/agent-1.jsonl', message: 'gone' };

  it('folds the rung and coverage into every failed preflight result and leaves ok results alone', () => {
    const info = { rung: 'store', coverage: COVERAGE, offerStoreFirst: false };
    const folded = withResumeRung(failure, info);
    assert.equal(folded.resumeRung, 'store');
    assert.deepEqual(folded.coverage, COVERAGE);
    const codex = withResumeRung({ ...failure, code: 'missing_codex_rollout' }, info);
    assert.equal(codex.resumeRung, 'store');
    assert.deepEqual(folded.storeTurns, { human: 0, total: 0, known: false }, 'no probe detail -> unknown, never claimed empty');
    assert.deepEqual(withResumeRung(failure, { rung: '' }).storeTurns, { human: 0, total: 0, known: false });
    assert.ok(Date.parse(folded.checkedAt) > 0, 'the fold stamps checkedAt');
    const counted = withResumeRung(failure, { ...info, detail: { storeTurns: { human: 2, total: 6, known: true } } });
    assert.deepEqual(counted.storeTurns, { human: 2, total: 6, known: true });
    // ANY failed preflight folds the ladder's answer, not only the two missing codes.
    const other = withResumeRung({ ok: false, code: 'agent_cli_not_found' }, { rung: 'native', detail: { storeTurns: { human: 3, total: 40, known: true } } });
    assert.equal(other.resumeRung, 'native');
    assert.equal(other.storeTurns.human, 3);
    assert.ok(Date.parse(other.checkedAt) > 0, 'the fold stamps checkedAt on a non-missing code too');
    assert.deepEqual(withResumeRung({ ok: true }, info), { ok: true });
  });

  it('validateResumeTarget carries options.resumeRung on a missing rollout', () => {
    const r = validateResumeTarget({
      agentType: 'codex', resumeId: 'agent-1', codexRolloutPath: path.join(os.tmpdir(), 'ctm-no-such-rollout.jsonl'),
      resumeRung: { rung: 'trash', coverage: COVERAGE, offerStoreFirst: false },
    });
    assert.equal(r.code, 'missing_codex_rollout');
    assert.equal(r.resumeRung, 'trash');
    assert.deepEqual(r.coverage, COVERAGE);
  });

  it('a rung that cannot restore is reported as is; a restore that puts nothing back names why', async () => {
    const reports = [];
    const deps = (rung, restore) => ({
      ctmSessionId: 'ctm-1', agentType: 'claude', report: (where) => reports.push(where),
      resolveRung: async () => ({ rung, coverage: COVERAGE, offerStoreFirst: false }),
      restore,
    });
    const refused = async () => ({ restored: [], plain: [], failed: [{ path: failure.storedPath, code: 'archive_missing' }], skipped: '' });
    const store = await enrichMissingTranscriptFailure(failure, deps('store', refused));
    assert.equal(store.restored, false);
    assert.equal(store.preflight.resumeRung, 'store');
    const failed = await enrichMissingTranscriptFailure(failure, deps('restore', refused));
    assert.equal(failed.restored, false);
    assert.equal(failed.preflight.restoreError, 'archive_missing');
    assert.deepEqual(reports, [], 'a refused restore is expected, not an error to report');
    const ok = await enrichMissingTranscriptFailure(failure, deps('restore', async () => ({ restored: [{ path: failure.storedPath, how: 'trash' }], plain: [], failed: [], skipped: '' })));
    assert.equal(ok.restored, true);
    const threw = await enrichMissingTranscriptFailure(failure, deps('restore', async () => { throw new Error('worker timed out'); }));
    assert.equal(threw.restored, false);
    assert.equal(threw.preflight.restoreError, 'worker timed out');
    assert.deepEqual(reports, ['resume-rung:restore']);
  });

  it('a preflight that names no path is resolved with the identity path; a preflight path still wins', async () => {
    const seen = [];
    const deps = {
      ctmSessionId: 'ctm-1', agentType: 'claude', report: () => {}, jsonlPath: '/id/path.jsonl', agentSessionId: 'id-agent',
      resolveRung: async (input) => { seen.push(input); return { rung: 'store', coverage: COVERAGE, offerStoreFirst: false }; },
      restore: async () => ({}),
    };
    const bare = { ...failure, storedPath: '', resumeId: '' };
    const r = await enrichMissingTranscriptFailure(bare, deps);
    assert.equal(seen[0].jsonlPath, '/id/path.jsonl');
    assert.equal(seen[0].agentSessionId, 'id-agent');
    assert.equal(r.preflight.resumeRung, 'store');
    await enrichMissingTranscriptFailure(failure, deps);
    assert.equal(seen[1].jsonlPath, failure.storedPath);
    assert.equal(seen[1].timeoutMs, undefined);
    await enrichMissingTranscriptFailure(failure, { ...deps, timeoutMs: 15000 });
    assert.equal(seen[2].timeoutMs, 15000);
  });

  it('an unavailable ladder leaves the failure untouched and reports it', async () => {
    const reports = [];
    const r = await enrichMissingTranscriptFailure(failure, {
      ctmSessionId: 'ctm-1', agentType: 'claude', report: (where) => reports.push(where),
      resolveRung: async () => { throw new Error('pool inactive'); }, restore: async () => ({}),
    });
    assert.equal(r.preflight, failure);
    assert.deepEqual(reports, ['resume-rung:resolve']);
  });
});

describe('HTTP handlers', () => {
  const identity = {
    ctm: { id: 'ctm-1' }, primary_agent_session_id: 'agent-1',
    primaryAgent: { agent_session_id: 'agent-1', provider: 'codex', jsonl_path: '/c/rollout-1.jsonl' },
  };
  function harness(extra = {}) {
    const res = { status: 0, body: null };
    const deps = {
      db: { getSessionIdentity: (id) => (id === 'ctm-1' ? identity : null) },
      getDbPath: () => '/tmp/x.db',
      trashRoot: '/tmp/trash',
      sendJsonResponse: (r, status, body) => { r.status = status; r.body = body; },
      readJsonRequestBody: async (req) => req.body,
      ...extra,
    };
    return { res, deps };
  }

  it('GET resume-rung returns the op result with the session provider and path; 400 without an id; 404 unknown', async () => {
    const seen = [];
    const { res, deps } = harness({ resolveResumeRung: async (input) => { seen.push(input); return { rung: 'store', offerStoreFirst: false, coverage: null, detail: {} }; } });
    await api.handleResumeRung({ url: '/api/session/resume-rung?ctmSessionId=ctm-1' }, res, deps);
    assert.equal(res.status, 200);
    assert.equal(res.body.rung, 'store');
    // Additive facts beside the unchanged ladder answer.
    assert.equal(res.body.origin, 'unknown');
    assert.deepEqual(res.body.storeTurns, { human: 0, total: 0, known: false });
    assert.ok(Date.parse(res.body.checkedAt) > 0);
    assert.deepEqual(res.body.detail, {});
    assert.deepEqual(seen[0], {
      ctmSessionId: 'ctm-1', agentSessionId: 'agent-1', provider: 'codex', jsonlPath: '/c/rollout-1.jsonl', dbPath: '/tmp/x.db', trashRoot: '/tmp/trash',
    });
    const none = harness(); await api.handleResumeRung({ url: '/api/session/resume-rung' }, none.res, none.deps);
    assert.equal(none.res.status, 400);
    const unknown = harness(); await api.handleResumeRung({ url: '/api/session/resume-rung?ctmSessionId=zzz' }, unknown.res, unknown.deps);
    assert.equal(unknown.res.status, 404);
  });

  it('GET resume-rung maps a busy pool to 503', async () => {
    const { res, deps } = harness({ resolveResumeRung: async () => { throw Object.assign(new Error('x'), { code: 'CTM_READ_POOL_INACTIVE' }); } });
    await api.handleResumeRung({ url: '/api/session/resume-rung?ctmSessionId=ctm-1' }, res, deps);
    assert.equal(res.status, 503);
  });

  it('POST restore-transcript: 200 once the transcript is back, 409 with the reason otherwise, 400 without an id', async () => {
    const calls = [];
    const back = { restored: [{ path: '/c/rollout-1.jsonl', how: 'archive' }], plain: [], failed: [{ path: '/c/x.txt', code: 'archive_missing' }], skipped: '' };
    const ok = harness({ restoreTranscript: async (input) => { calls.push(input); return back; } });
    await api.handleRestoreTranscript({ body: { ctmSessionId: 'ctm-1' } }, ok.res, ok.deps);
    assert.equal(ok.res.status, 200);
    assert.deepEqual(ok.res.body, { restored: true, failed: back.failed });
    assert.deepEqual(calls[0], { ctmSessionId: 'ctm-1', provider: 'codex', sourcePath: '/c/rollout-1.jsonl' });
    const refused = harness({ restoreTranscript: async () => ({ restored: [], plain: [], failed: [{ path: '/c/rollout-1.jsonl', code: 'archive_missing' }], skipped: '' }) });
    await api.handleRestoreTranscript({ body: { ctmSessionId: 'ctm-1' } }, refused.res, refused.deps);
    assert.equal(refused.res.status, 409);
    assert.equal(refused.res.body.code, 'archive_missing');
    const secondary = harness({ restoreTranscript: async () => ({ restored: [], plain: [], failed: [], skipped: 'not_primary' }) });
    await api.handleRestoreTranscript({ body: { ctmSessionId: 'ctm-1' } }, secondary.res, secondary.deps);
    assert.equal(secondary.res.status, 409);
    assert.equal(secondary.res.body.error, 'not_primary');
    const bad = harness(); await api.handleRestoreTranscript({ body: {} }, bad.res, bad.deps);
    assert.equal(bad.res.status, 400);
  });

  it('POST restore-transcript by jsonlPath: a Memda log inside the sessions dir restores; anything else is 400 invalid_path', async () => {
    const dir = path.join(path.sep, 'memda-test', 'sessions');
    const file = path.join(dir, 's1.jsonl');
    const calls = [];
    const restoreTranscript = async (input) => { calls.push(input); return { restored: [{ path: file, how: 'archive' }], plain: [], failed: [], skipped: '' }; };
    const ok = harness({ restoreTranscript, memdaSessionsDir: () => dir });
    await api.handleRestoreTranscript({ body: { jsonlPath: file } }, ok.res, ok.deps);
    assert.equal(ok.res.status, 200);
    assert.deepEqual(ok.res.body, { restored: true, failed: [] });
    assert.deepEqual(calls, [{ provider: 'memda', sourcePath: file }]);

    for (const bad of [path.join(path.sep, 'elsewhere', 's1.jsonl'), `${dir}/../escape.jsonl`, `${dir}-evil/x.jsonl`, path.join(dir, 's1.jsonl.zst'), dir]) {
      const h = harness({ restoreTranscript, memdaSessionsDir: dir });
      await api.handleRestoreTranscript({ body: { jsonlPath: bad } }, h.res, h.deps);
      assert.equal(h.res.status, 400, bad);
      assert.equal(h.res.body.error, 'invalid_path', bad);
    }
    assert.equal(calls.length, 1, 'a rejected path never reaches restoreTranscript');

    const secondary = harness({ restoreTranscript: async () => ({ restored: [], plain: [], failed: [], skipped: 'not_primary' }), memdaSessionsDir: dir });
    await api.handleRestoreTranscript({ body: { jsonlPath: file } }, secondary.res, secondary.deps);
    assert.equal(secondary.res.status, 409);
    assert.equal(secondary.res.body.error, 'not_primary');
  });
});

describe('registry', () => {
  it('resolveResumeRung is an interactive read-pool op with a 500 ms budget', () => {
    assert.equal(READ_POOL_OPS.resolveResumeRung.class, 'interactive');
    assert.equal(READ_POOL_OPS.resolveResumeRung.expectedMs, 500);
  });
});

// The one "removed" sentence. It states the fact with its size and last-seen date,
// and whether CTM kept a copy it can put back -- never a path, never an instruction to move a file, and
// never a promise that Retry will work.
describe('_removedTranscriptSentence', () => {
  const FIELDS = { lastSeenBytes: 76000000, lastSeenAt: '2026-01-15T00:00:00.000Z', trashPath: '/x/trash/r.jsonl' };
  it('names the size, the last-seen date and the kept copy when the trash lookup found one', () => {
    assert.equal(
      _removedTranscriptSentence(FIELDS),
      'was removed from this machine (72.5 MB, last seen 2026-01-15). CTM kept a copy and can put it back.',
    );
  });
  it('says only what CTM still has when there is no trash copy', () => {
    assert.equal(
      _removedTranscriptSentence({ ...FIELDS, trashPath: '' }),
      'was removed from this machine (72.5 MB, last seen 2026-01-15). CTM still has the cached conversation history.',
    );
  });
  it('carries no path and no file instruction, and degrades honestly without a last-seen stamp', () => {
    for (const sentence of [_removedTranscriptSentence(FIELDS), _removedTranscriptSentence({ ...FIELDS, trashPath: '' })]) {
      assert.doesNotMatch(sentence, /\/x\/|move it back|Retry will work|Check again/);
    }
    assert.equal(
      _removedTranscriptSentence({ lastSeenBytes: 0, lastSeenAt: '', trashPath: '' }),
      'was removed from this machine (0 B, last seen an earlier session). CTM still has the cached conversation history.',
    );
  });
});
