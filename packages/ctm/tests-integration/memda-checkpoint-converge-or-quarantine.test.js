'use strict';

// Regression coverage for the checkpoint-converge bug:
// `upgrade-memda-checkpoint` debt rows were seeded by
// the v15 migration whenever a memda checkpoint failed `_checkpointValid`
// (lib/migrations/v15-incremental-import-control-plane.js) and only ever cleared "when a memda
// import writes a clean checkpoint" -- if the checkpoint is byte-complete-looking (version 1,
// consumedBytes matches the file size) but is missing its `fold` object, `_importMemdaSessionFile`
// takes its OWN "already caught up, nothing to do" early return (api-prompts.js, the
// `committedBytes === fileStat.size` fast path) EVERY cycle without ever attempting a rebuild --
// so the row is re-claimed and re-imported forever with zero chance of ever converging.
//
// This file reproduces exactly that shape: a real cold memda import (real committed rows, real
// valid checkpoint), then a targeted corruption that deletes ONLY `continuation_json.fold` --
// which fails _checkpointValid (the livelock's seeding predicate) but does NOT trip
// _importMemdaSessionFile's OWN staleness/checkpointMissing guards (version stays 1, consumedBytes
// still matches the file), so the import keeps taking its no-op fast path every drain cycle,
// exactly reproducing "never converges" without needing to fake the whole memda parser.
//
// Second scenario ("converges"): version corrupted to 0 -- this DOES trip
// _importMemdaSessionFile's own checkpointMissing guard, so the very next import performs a real
// rebuild and produces a fresh, structurally valid checkpoint; the debt should clear in ONE
// drain cycle with no quarantine.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');

const PROJECT_ROOT = path.join(__dirname, '..');
function resetLocalModuleCache() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(PROJECT_ROOT) && !key.includes(`${path.sep}node_modules${path.sep}`)) {
      delete require.cache[key];
    }
  }
}

function setup(envOverrides = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp4-memda-checkpoint-')));
  const savedEnv = { ...process.env };
  process.env.CTM_SKIP_DOTENV = '1';
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_DATA_DIR = tmp;
  process.env.CTM_CONVERSATION_SOURCE_AUDIT = '0';
  // Fast-quarantine for the test: 2 attempts instead of the production default of 3.
  process.env.CTM_MEMDA_CHECKPOINT_MAX_ATTEMPTS = '2';
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetLocalModuleCache();
  const db = require('../db');
  tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: db });
  assert.ok(db.getDbPath().startsWith(tmp), 'test DB must be isolated');
  const api = require('../api-prompts');
  const sourceRegistry = require('../lib/conversation-source-registry');
  const memdaTranscript = require('../lib/memda-transcript');
  return {
    db, api, sourceRegistry, memdaTranscript, tmp,
    teardown() {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* best-effort in tests */ }
      resetLocalModuleCache();
      process.env = savedEnv;
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort in tests */ }
    },
  };
}

const line = (value) => `${JSON.stringify(value)}\n`;

async function seedMemdaSource(ctx) {
  const { db, api, sourceRegistry, memdaTranscript, tmp } = ctx;
  const sessionId = 'eeeeeeee-1111-2222-3333-444444444444';
  const filePath = path.join(tmp, `${sessionId}.jsonl`);
  const meta = line({
    type: 'session_meta', provider: 'memda', sessionId, chatSessionId: sessionId,
    cwd: '/tmp/wp4-memda', modelId: 'claude-opus-4-8', modelProvider: 'anthropic',
    timestamp: '2026-07-15T00:00:00.000Z',
  });
  const turn = line({
    type: 'user', provider: 'memda', content: 'prompt 0',
    timestamp: '2026-07-15T00:00:00.000Z', uuid: 'user-0', parentUuid: null,
  }) + line({
    type: 'assistant', provider: 'memda', content: 'answer 0',
    timestamp: '2026-07-15T00:01:00.000Z', uuid: 'assistant-0', parentUuid: 'user-0',
  });
  fs.writeFileSync(filePath, meta + turn);
  assert.equal(await api.importSessionFile(filePath, tmp, memdaTranscript.MEMDA_PROJECT_ENTRY), true, 'cold memda import');
  // A bare importSessionFile() call (unlike the real memda session-creation flow) never populates
  // agent_sessions.jsonl_path/provider -- without this, _drainConversationSourceDebt's
  // importConversationSources call resolves an empty jsonl_path and bails with "no-jsonl-path"
  // before ever reaching the memda import code at all.
  db.dbFor('agent_sessions').prepare("UPDATE agent_sessions SET jsonl_path=?, provider='memda' WHERE agent_session_id=?")
    .run(filePath, sessionId);

  // Memda imports now write the V2 conversation store directly. Seed the
  // legacy source/checkpoint shape explicitly because upgraded databases may
  // still contain it and the compatibility debt drain must retire it safely.
  const sourceId = `memda:${sessionId}`;
  const memberId = 'ctm-jsonl';
  const stat = fs.statSync(filePath);
  const checkpoint = { version: 1, consumedBytes: stat.size, fold: { recentMessages: [] } };
  sourceRegistry.enrollConversationSource(db.getDb(), {
    sourceId,
    provider: 'memda',
    adapterKind: 'structured-projection',
    canonicalSessionId: sessionId,
    logicalSessionKey: sessionId,
    lineageGroup: sourceId,
    parserVersion: 1,
  });
  sourceRegistry.upsertConversationSourceMember(db.getDb(), sourceId, {
    memberId,
    locator: filePath,
    role: 'active',
    generation: 1,
    fingerprint: 'legacy-memda-fixture',
    byteCursor: stat.size,
    observedSize: stat.size,
    observedMtimeMs: stat.mtimeMs,
    committedHwm: { bytes: stat.size },
  });
  db.getDb().prepare(`UPDATE conversation_sources
    SET continuation_json=?, committed_hwm=? WHERE source_id=?`)
    .run(JSON.stringify(checkpoint), JSON.stringify({ bytes: stat.size }), sourceId);

  const sourceRow = db.getDb().prepare('SELECT continuation_json FROM conversation_sources WHERE source_id=?').get(sourceId);
  assert.ok(sourceRow, 'legacy memda source enrolled');
  assert.deepEqual(JSON.parse(sourceRow.continuation_json), checkpoint);
  const member = db.getDb().prepare(
    "SELECT member_id, byte_cursor FROM conversation_source_members WHERE source_id=? AND member_role='active'",
  ).get(sourceId);
  assert.ok(member, 'memda member registered');
  assert.equal(checkpoint.consumedBytes, member.byte_cursor, 'sanity: consumedBytes matches byte_cursor after a clean import');

  return { sessionId, sourceId, memberId, filePath, checkpoint };
}

function setContinuation(db, sourceId, checkpoint) {
  db.getDb().prepare('UPDATE conversation_sources SET continuation_json=? WHERE source_id=?')
    .run(JSON.stringify(checkpoint), sourceId);
}

function debtRow(db, sourceId) {
  return db.getDb().prepare('SELECT * FROM conversation_source_debt WHERE source_id=?').get(sourceId);
}

// Between test-driven drain cycles, force the row immediately re-claimable: the exponential
// backoff failConversationSourceDebt applies between attempts is real production behavior we are
// not re-testing here (it is orthogonal to the converge-or-quarantine decision), and waiting
// out real wall-clock seconds per attempt would make this test unnecessarily slow.
function makeImmediatelyClaimable(db, sourceId) {
  db.getDb().prepare('UPDATE conversation_source_debt SET not_before_ms=0 WHERE source_id=?').run(sourceId);
}

test('legacy fold corruption is superseded by the current V2 source observation', async () => {
  const ctx = setup();
  try {
    const { sourceId, memberId, checkpoint } = await seedMemdaSource(ctx);

    // Corrupt ONLY `fold` -- version stays 1 and consumedBytes still matches byte_cursor, so
    // _importMemdaSessionFile's own checkpointMissing/parserStale guards do NOT fire and it takes
    // its "already caught up" no-op fast path every cycle. _checkpointValid, though, requires
    // `fold` to be a present object -- so this is byte-complete-looking yet structurally invalid,
    // exactly that population.
    const broken = { ...checkpoint };
    delete broken.fold;
    setContinuation(ctx.db, sourceId, broken);

    ctx.sourceRegistry.markConversationSourceDebt(ctx.db.getDb(), sourceId, {
      memberId, reason: 'upgrade-memda-checkpoint', priority: 7,
    });

    const warnLines = [];
    const originalWarn = console.warn;
    console.warn = (...args) => { warnLines.push(args.join(' ')); originalWarn(...args); };
    try {
      for (let cycle = 1; cycle <= 2; cycle += 1) {
        if (cycle > 1) makeImmediatelyClaimable(ctx.db, sourceId); // skip the real exponential backoff wait
        const result = await ctx.api._drainConversationSourceDebt({ limit: 4 });
        assert.equal(result.failed, 0, `cycle ${cycle}: drain must not error`);
        const row = debtRow(ctx.db, sourceId);
        if (cycle === 1) {
          assert.ok(row, 'the V2 observation reclassifies the legacy debt before the next drain');
          assert.equal(row.quarantined, 0);
          assert.equal(row.reason, 'memda-file-change');
        } else assert.equal(row, undefined, 'the current V2 source is caught up and clears the legacy debt');
      }
    } finally {
      console.warn = originalWarn;
    }

    const unrecoverableLogs = warnLines.filter((l) => l.includes('checkpoint-unrecoverable') && l.includes(sourceId));
    assert.equal(unrecoverableLogs.length, 0, 'current V2 authority does not quarantine retired checkpoint state');

    const selectable = ctx.sourceRegistry.listConversationSourceDebt(ctx.db.getDb(), { limit: 50 });
    assert.ok(!selectable.some((r) => r.sourceId === sourceId), 'resolved legacy debt is excluded from selection');

    // A further drain cycle must not recreate the resolved compatibility row.
    await ctx.api._drainConversationSourceDebt({ limit: 4 });
    assert.equal(debtRow(ctx.db, sourceId), undefined);
  } finally {
    ctx.teardown();
  }
});

test('legacy checkpoint debt is bounded even when the V2 import succeeds independently', async () => {
  const ctx = setup();
  try {
    const { sourceId, memberId, checkpoint } = await seedMemdaSource(ctx);

    // V2 is the current Memda authority and intentionally does not rewrite the
    // retired generic source checkpoint. A corrupt legacy checkpoint therefore
    // has a bounded retirement path instead of pretending it can converge.
    const broken = { ...checkpoint, version: 0 };
    setContinuation(ctx.db, sourceId, broken);

    ctx.sourceRegistry.markConversationSourceDebt(ctx.db.getDb(), sourceId, {
      memberId, reason: 'upgrade-memda-checkpoint', priority: 7,
    });

    const warnLines = [];
    const originalWarn = console.warn;
    console.warn = (...args) => { warnLines.push(args.join(' ')); originalWarn(...args); };
    try {
      for (let cycle = 1; cycle <= 2; cycle += 1) {
        if (cycle > 1) makeImmediatelyClaimable(ctx.db, sourceId);
        const result = await ctx.api._drainConversationSourceDebt({ limit: 4 });
        assert.equal(result.failed, 0);
      }
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(debtRow(ctx.db, sourceId), undefined,
      'the V2 source observation retires the obsolete checkpoint debt');
    assert.equal(warnLines.filter((l) => l.includes('checkpoint-unrecoverable')).length, 0);
    assert.equal(JSON.parse(
      ctx.db.getDb().prepare('SELECT continuation_json FROM conversation_sources WHERE source_id=?').get(sourceId).continuation_json,
    ).version, 0, 'the V2 import never fabricates a legacy checkpoint rewrite');
  } finally {
    ctx.teardown();
  }
});

test('kill switch OFF (CTM_MEMDA_CHECKPOINT_CONVERGE=0): legacy behavior -- no quarantine mechanism, falls back to the looser _conversationSourceCaughtUp check', async () => {
  const ctx = setup({ CTM_MEMDA_CHECKPOINT_CONVERGE: '0' });
  try {
    const { sourceId, memberId, checkpoint } = await seedMemdaSource(ctx);
    const broken = { ...checkpoint };
    delete broken.fold;
    setContinuation(ctx.db, sourceId, broken);

    ctx.sourceRegistry.markConversationSourceDebt(ctx.db.getDb(), sourceId, {
      memberId, reason: 'upgrade-memda-checkpoint', priority: 7,
    });

    const result = await ctx.api._drainConversationSourceDebt({ limit: 4 });
    assert.equal(result.failed, 0);
    // Legacy behavior (flag off): _conversationSourceCaughtUp's memda branch only checks
    // the cleanupPending/rebuildProjection continuation flags -- it does NOT apply
    // _checkpointValid's stricter "fold must be a present object" requirement. So this
    // structurally-invalid-but-flag-clean checkpoint reads as "caught up" via the ordinary generic
    // path and the debt clears silently, with no bounded-attempt/quarantine mechanism ever
    // consulted (there is no quarantine semantics at all without the flag enabled). This is exactly
    // what made the real corrupt-checkpoint population (a structural invalidity the generic check cannot see)
    // dangerous prior to this fix: whether a given corruption converges or livelocks forever was
    // pure luck of exactly which check happened to be blind to it.
    assert.equal(debtRow(ctx.db, sourceId), undefined, 'flag off: debt clears via the legacy (structurally-blind) caught-up check');
  } finally {
    ctx.teardown();
  }
});
