// @test-inputs: ../../../lib/program/lane-outcome.js ../../../lib/migrations/v78-program-lane-outcomes.js ../../../lib/program/program-ops.js ../../../lib/program/lane-close.js ../../../lib/program/store-read.js ../../../lib/storage/program-store.js ../../../lib/storage/program-criteria-store.js ../../../lib/landing/queue.js ../../../lib/landing/git.js ../../../lib/transcript-source.js ../../../bin/lane-outcomes-backfill.js ../../../bin/lead-scorecard.js ../../../lib/program/report.js ../../../lib/program/program-close.js ../../../lib/program/watchdog.js ../../../lib/program/watchdog-lane-steps.js ../../../lib/program/lane-create.js ../../../lib/migrations/v89-lane-outcome-policy-columns.js ../../../lib/migrations/v86-lane-final-reviews.js ../../../lib/storage/lane-review-store.js ../../../lib/program/lane-marker.js ../../../lib/lane-review/constants.js
'use strict';
const S = require('../state');
const popenStore = require('../parts/01-open-store');
const os = require('node:os');
const laneOutcome = require('../../../lib/program/lane-outcome');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const POLICY_AT = '2026-11-29T00:00:00.000Z';
const ECONOMY_MODEL = 'deepseek-v4';
const STRONG_MODEL = 'claude-opus-4-5';



S.describe('a T4 lane records the takeover trigger and the role of its FIRST model', () => {
  S.test('takeover_trigger T4, lead_role economy (the first history entry), not strong', async () => {
    const ticket = 'lane_policy_000000000010';
    const modelChoice = {
      // The escalated (final) choice, with the pre-takeover economy pick as the FIRST history entry.
      model: STRONG_MODEL, route: 'opencode', source: 'escalation', reason: 'T4',
      history: [
        { model: ECONOMY_MODEL, route: null, source: 'rule', at: '2026-11-29T00:00:00.000Z' },
        { model: STRONG_MODEL, route: 'opencode', source: 'escalation', at: '2026-11-29T00:10:00.000Z' },
      ],
    };
    const { db } = popenStore.policyWorld({ ticket, modelChoice });
    const { root, placementJson } = popenStore.markedWorktree(popenStore.economyMarker({ ticketId: ticket }));
    try {
      S.createProgramStore({ getCoreDb: () => db }).mutate('programLaneUpdate', { ticketId: ticket, placementJson, updatedAt: POLICY_AT });
      const built = await S.buildLaneOutcomeRow(ticket, { db, now: POLICY_AT, readLanding: S.SETTLED });
      assert.equal(built.row.takeover_trigger, 'T4');
      assert.equal(built.row.lead_role, 'economy', 'the FIRST model (economy), never the escalated strong one');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  S.test('an unknown escalation reason is NULL, and T1/T2/T3 are not takeovers', async () => {
    for (const reason of ['T1', 'T2', 'T3', 'T9', 'whatever']) {
      const ticket = `lane_policy_00000000${String(reason).length}${reason.length}`;
      const modelChoice = { model: STRONG_MODEL, route: null, source: 'escalation', reason };
      const w = popenStore.policyWorld({ ticket, modelChoice });
      const built = await S.buildLaneOutcomeRow(ticket, { db: w.db, now: POLICY_AT, readLanding: S.SETTLED });
      assert.equal(built.row.takeover_trigger, null, `${reason} is not a takeover trigger`);
      assert.equal(built.row.lead_role, null, 'no marker pair → no role');
    }
  });
});

S.describe('a FRESH-TAKEOVER lane records T4/T7 from its durable event, else NULL', () => {
  // The sibling fresh-takeover lane starts a NEW strong worker for T4/T7, so the lane's modelChoice no
  // longer reads source:'escalation'; the only durable trace is this `lane.stage` row (lib/lane-review/
  // fresh-takeover.js). Insert one exactly as `emitStageEvent` writes it.
  const emitFreshTakeover = (db, ticketId, trigger, extra = {}) => {
    db.prepare(`INSERT INTO program_events
      (program_id, target_ctm_session_id, kind, payload_json, state, attempt_count, next_retry_at_ms, created_at_ms)
      VALUES (?, ?, 'lane.stage', ?, 'delivered', 0, ?, ?)`).run(
      'prg_policy', 'sess-tl-1',
      JSON.stringify({ reason: 'fresh_takeover', trigger, ticket_id: ticketId, slug: 'lane-policy', dedup_key: `${trigger}:x`, ...extra }),
      POLICY_AT, POLICY_AT,
    );
  };

  S.test('a T4 event writes T4 — even though the lane choice is not `source:escalation`', async () => {
    const ticket = 'lane_policy_000000000040';
    // A fresh takeover does NOT switch the lead model, so a plain (non-escalation) choice is the norm.
    const { db } = popenStore.policyWorld({ ticket, modelChoice: { model: STRONG_MODEL, route: null, source: 'rule' } });
    emitFreshTakeover(db, ticket, 'T4');
    const built = await S.buildLaneOutcomeRow(ticket, { db, now: POLICY_AT, readLanding: S.SETTLED });
    assert.equal(built.row.takeover_trigger, 'T4');
  });

  S.test('a T7 event writes T7', async () => {
    const ticket = 'lane_policy_000000000041';
    const { db } = popenStore.policyWorld({ ticket, modelChoice: { model: STRONG_MODEL, route: null, source: 'rule' } });
    emitFreshTakeover(db, ticket, 'T7');
    const built = await S.buildLaneOutcomeRow(ticket, { db, now: POLICY_AT, readLanding: S.SETTLED });
    assert.equal(built.row.takeover_trigger, 'T7');
  });

  S.test('no fresh-takeover event → NULL (the ordinary case)', async () => {
    const ticket = 'lane_policy_000000000042';
    const { db } = popenStore.policyWorld({ ticket, modelChoice: { model: ECONOMY_MODEL, route: null, source: 'rule' } });
    const built = await S.buildLaneOutcomeRow(ticket, { db, now: POLICY_AT, readLanding: S.SETTLED });
    assert.equal(built.row.takeover_trigger, null);
  });

  S.test('an event for ANOTHER lane, or a non-fresh trigger, never leaks onto this lane', async () => {
    const ticket = 'lane_policy_000000000043';
    const { db } = popenStore.policyWorld({ ticket, modelChoice: { model: ECONOMY_MODEL, route: null, source: 'rule' } });
    emitFreshTakeover(db, 'lane_policy_000000000099', 'T4'); // another lane's takeover row
    emitFreshTakeover(db, ticket, 'T8'); // T8 is not a FRESH-takeover trigger
    const built = await S.buildLaneOutcomeRow(ticket, { db, now: POLICY_AT, readLanding: S.SETTLED });
    assert.equal(built.row.takeover_trigger, null);
  });

  S.test('the ordinary escalation path is unchanged: source:escalation still records T4 with no event', async () => {
    const ticket = 'lane_policy_000000000044';
    const { db } = popenStore.policyWorld({ ticket, modelChoice: { model: STRONG_MODEL, route: null, source: 'escalation', reason: 'T4' } });
    const built = await S.buildLaneOutcomeRow(ticket, { db, now: POLICY_AT, readLanding: S.SETTLED });
    assert.equal(built.row.takeover_trigger, 'T4');
  });
});

S.describe('always-NULL columns and an old lane with no marker', () => {
  S.test('a lane with no worktree writes today\'s row plus NULLs / [] and never throws', async () => {
    const w = popenStore.policyWorld({ ticket: 'lane_policy_000000000020' });
    const built = await S.buildLaneOutcomeRow(w.ticket, { db: w.db, now: POLICY_AT, readLanding: S.SETTLED });
    assert.equal(built.ok, true);
    const row = built.row;
    assert.equal(row.label, 'delivered', 'the pre-existing row is unchanged');
    assert.equal(row.judgement_kinds, '[]');
    for (const column of S.POLICY_COLUMNS.filter((c) => c !== 'judgement_kinds')) {
      assert.equal(row[column], null, `${column} is NULL with no marker`);
    }
    // ...and it really lands in the store.
    assert.equal((await S.recordLaneOutcome(w.ticket, { db: w.db, now: POLICY_AT, readLanding: S.SETTLED })).ok, true);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lane_outcomes').get().n, 1);
  });

  S.test('a marker WITHOUT the new keys is the same as no marker (NULLs / [])', async () => {
    const ticket = 'lane_policy_000000000021';
    const { db } = popenStore.policyWorld({ ticket });
    // A v1 marker from before cell/pair/level were declared.
    const { root, placementJson } = popenStore.markedWorktree({ version: 1, programId: 'prg_policy', ticketId: ticket, branch: 'lane/old' });
    try {
      S.createProgramStore({ getCoreDb: () => db }).mutate('programLaneUpdate', { ticketId: ticket, placementJson, updatedAt: POLICY_AT });
      const built = await S.buildLaneOutcomeRow(ticket, { db, now: POLICY_AT, readLanding: S.SETTLED });
      assert.equal(built.row.cell, null);
      assert.equal(built.row.pair_key, null);
      assert.equal(built.row.lead_role, null);
      assert.equal(built.row.review_level_final, null);
      assert.equal(built.row.judgement_kinds, '[]');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

S.describe('a throwing reader NULLs only its own columns', () => {
  S.test('a throwing final-review reader leaves cell/pair/label intact', async () => {
    const ticket = 'lane_policy_000000000030';
    const { db } = popenStore.policyWorld({ ticket });
    const { root, placementJson } = popenStore.markedWorktree(popenStore.economyMarker({ ticketId: ticket }));
    try {
      S.createProgramStore({ getCoreDb: () => db }).mutate('programLaneUpdate', { ticketId: ticket, placementJson, updatedAt: POLICY_AT });
      const built = await S.buildLaneOutcomeRow(ticket, {
        db, now: POLICY_AT, readLanding: S.SETTLED,
        readFinalReviews: () => { throw new Error('lane_final_reviews is on fire'); },
      });
      assert.equal(built.ok, true, 'the row still lands');
      assert.equal(built.row.review_rounds, null);
      assert.equal(built.row.first_review_verdict, null);
      assert.equal(built.row.cell, 'bugfix/recipe/ordinary', 'only the failed reader\'s columns are NULL');
      assert.equal(built.row.label, 'delivered');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  S.test('a throwing cost reader leaves the other columns intact', async () => {
    const ticket = 'lane_policy_000000000031';
    const { db } = popenStore.policyWorld({ ticket });
    const { root, placementJson } = popenStore.markedWorktree(popenStore.economyMarker({ ticketId: ticket }));
    try {
      S.createProgramStore({ getCoreDb: () => db }).mutate('programLaneUpdate', { ticketId: ticket, placementJson, updatedAt: POLICY_AT });
      const built = await S.buildLaneOutcomeRow(ticket, {
        db, now: POLICY_AT, readLanding: S.SETTLED,
        readLaneCost: () => { throw new Error('usage.db unreachable'); },
      });
      assert.equal(built.ok, true);
      assert.equal(built.row.cost_usd_total, null);
      assert.equal(built.row.cost_usd_strong, null);
      assert.equal(built.row.cost_usd_economy, null);
      assert.equal(built.row.lead_role, 'economy');
      assert.equal(built.row.cell, 'bugfix/recipe/ordinary');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  S.test('a throwing marker reader NULLs the marker columns and still lands the row', async () => {
    const ticket = 'lane_policy_000000000032';
    const { db } = popenStore.policyWorld({ ticket });
    const built = await S.buildLaneOutcomeRow(ticket, {
      db, now: POLICY_AT, readLanding: S.SETTLED,
      readLaneMarker: () => { throw new Error('worktree unreadable'); },
    });
    assert.equal(built.ok, true);
    assert.equal(built.row.cell, null);
    assert.equal(built.row.pair_key, null);
    assert.equal(built.row.judgement_kinds, '[]');
    assert.equal(built.row.label, 'delivered');
  });
});

/* ------------------------------------------------------------------ *
 * The backfill's dry run still runs, with the new keys
 * ------------------------------------------------------------------ */

S.describe('bin/lane-outcomes-backfill.js --dry-run calls the same builder', () => {
  S.test('the dry run prints rows carrying the new keys and writes nothing', async () => {
    const ticket = 'lane_policy_000000000040';
    const { db } = popenStore.policyWorld({ ticket });
    const report = await S.backfill.runBackfill({ db, dryRun: true, now: POLICY_AT });
    assert.equal(report.written, 0, 'a dry run writes nothing');
    assert.equal(report.rows.length, 1);
    const row = report.rows[0];
    for (const key of ['work_type', 'nature', 'nature_observed', 'judgement_kinds', 'risk', 'cell', 'pair_key',
      'strong_model', 'economy_model', 'lead_role', 'policy_basis', 'review_level_initial', 'review_level_final',
      'review_rounds', 'first_review_verdict', 'takeover_trigger', 'cost_usd_total', 'cost_usd_strong',
      'cost_usd_economy', 'escapes_7d']) {
      assert.ok(Object.prototype.hasOwnProperty.call(row, key), `the dry-run row is missing ${key}`);
    }
    assert.equal(row.judgement_kinds, '[]');
    assert.equal(row.escapes_7d, null);
    assert.equal(row.nature_observed, null);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='program_lane_outcomes'").get(), undefined,
      'the dry run writes no DDL either');
  });
});

/* ------------------------------------------------------------------ *
 * The marker snapshot handed to the writers
 * ------------------------------------------------------------------ */

S.describe('the laneEnd snapshot survives the marker clear', () => {
  S.test('a lane with no worktree but a deps.laneMarker snapshot fills the marker columns', async () => {
    const ticket = 'lane_policy_000000000060';
    const { db } = popenStore.policyWorld({ ticket }); // no placement → no worktree at all
    const built = await S.buildLaneOutcomeRow(ticket, { db, now: POLICY_AT, readLanding: S.SETTLED, laneMarker: popenStore.economyMarker({ ticketId: ticket }) });
    assert.equal(built.ok, true);
    assert.equal(built.row.cell, 'bugfix/recipe/ordinary');
    assert.equal(built.row.pair_key, S.PAIR_KEY);
    assert.equal(built.row.strong_model, STRONG_MODEL);
    assert.equal(built.row.economy_model, ECONOMY_MODEL);
    assert.equal(built.row.lead_role, 'economy');
    assert.equal(built.row.review_level_initial, 'L0');
    assert.equal(built.row.review_level_final, 'L1');
    assert.equal(built.row.judgement_kinds, JSON.stringify(['external_contract']));
  });

  S.test('laneEnd snapshots the marker BEFORE it clears it, so the written row keeps the cell', async () => {
    const { db, store } = popenStore.openPolicyStore();
    let markerPresentAtClear = null;
    const clearCalls = [];
    const deps = {
      db,
      mutate: store.mutate,
      staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
      now: () => new Date(POLICY_AT),
      readLanding: () => S.SETTLED(),
      // The injected clear DELETES the file (as production's clearLaneMarker does), and records whether
      // the marker was still there when it ran — true only if the snapshot was taken first.
      clearLaneMarker: async ({ worktreePath }) => {
        clearCalls.push(worktreePath);
        markerPresentAtClear = fs.existsSync(path.join(worktreePath, '.git', S.MARKER_FILENAME));
        fs.rmSync(path.join(worktreePath, '.git'), { recursive: true, force: true });
        return { removed: true };
      },
    };
    const started = await S.startProgram({ callerSessionId: 'sess-em', slug: 'prog-snap' }, deps);
    const lane = store.mutate('programLaneCreate', {
      programId: started.program_id, slug: 'lane-snap', title: 'prog-snap/lane-snap', laneClass: 'implementation',
      whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '', ctmSessionId: 'sess-tl-snap', createdAt: POLICY_AT,
      // The lane's FIRST model — `lead_role` matches it against the marker pair ('economy' here).
      modelChoiceJson: JSON.stringify({ model: ECONOMY_MODEL, route: null, source: 'rule' }),
    });
    // A real worktree + marker for THIS lane's ticket, then point the lane at it.
    const { root, placementJson } = popenStore.markedWorktree(popenStore.economyMarker({ ticketId: lane.ticket_id }));
    store.mutate('programLaneUpdate', { ticketId: lane.ticket_id, placementJson, updatedAt: POLICY_AT });
    try {
      const ended = await S.laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'stopped' }, deps);
      assert.equal(ended.ok, true, 'the end stands');
      assert.deepEqual(clearCalls, [root], 'the lane\'s own worktree marker is cleared');
      assert.equal(markerPresentAtClear, true, 'the marker was still on disk when the clear ran → the snapshot came first');
      assert.equal(fs.existsSync(path.join(root, '.git', S.MARKER_FILENAME)), false, 'the clear did remove it');

      const row = db.prepare('SELECT * FROM program_lane_outcomes WHERE ticket_id = ?').get(lane.ticket_id);
      assert.ok(row, 'the ledger row landed');
      assert.equal(row.cell, 'bugfix/recipe/ordinary', 'the row kept the snapped marker cell after the file was deleted');
      assert.equal(row.pair_key, S.PAIR_KEY);
      assert.equal(row.lead_role, 'economy');
      assert.equal(row.review_level_final, 'L1');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

S.describe('a non-object deps.laneMarker is ignored and the worktree read is used', () => {
  S.test('a string/array/number/boolean laneMarker falls back to the worktree read', async () => {
    const ticket = 'lane_policy_000000000061';
    const { db } = popenStore.policyWorld({ ticket });
    const { root, placementJson } = popenStore.markedWorktree(popenStore.economyMarker({ ticketId: ticket }));
    try {
      S.createProgramStore({ getCoreDb: () => db }).mutate('programLaneUpdate', { ticketId: ticket, placementJson, updatedAt: POLICY_AT });
      for (const bad of ['cell/x', ['cell'], 42, true]) {
        const built = await S.buildLaneOutcomeRow(ticket, { db, now: POLICY_AT, readLanding: S.SETTLED, laneMarker: bad });
        assert.equal(built.row.cell, 'bugfix/recipe/ordinary',
          `a non-object laneMarker (${JSON.stringify(bad)}) must be ignored so the worktree read still runs`);
        assert.equal(built.row.lead_role, 'economy');
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
S.endDeps = (store, db) => ({ db, mutate: store.mutate, clearLaneMarker: async () => ({ removed: false }), staffingDeps: { getSetting: () => null, listModelOptions: () => [] }, now: () => new Date(POLICY_AT), readLanding: () => S.SETTLED() });
S.laneSignals = (db, ticketId) => JSON.parse(db.prepare('SELECT counts_json FROM program_lane_outcomes WHERE ticket_id = ?').get(ticketId).counts_json).nature_signals;

S.test('counts_json carries nature_signals only when a caller supplied it', async () => {
  const w = popenStore.policyWorld({ ticket: 'lane_policy_000000000070' });
  const none = await S.buildLaneOutcomeRow(w.ticket, { db: w.db, now: POLICY_AT, readLanding: S.SETTLED });
  assert.equal('nature_signals' in JSON.parse(none.row.counts_json), false, 'never invented');
  const signals = { v: 1, matcher: 2, comparator: 0, timer_retry: 0, error_code: 0, files: 1, read: 'ok' };
  const some = await S.buildLaneOutcomeRow(w.ticket, { db: w.db, now: POLICY_AT, readLanding: S.SETTLED, natureSignals: signals });
  assert.deepEqual(JSON.parse(some.row.counts_json).nature_signals, signals);
  const bad = await S.buildLaneOutcomeRow(w.ticket, { db: w.db, now: POLICY_AT, readLanding: S.SETTLED, natureSignals: 'ok' });
  assert.equal('nature_signals' in JSON.parse(bad.row.counts_json), false, 'a non-object is ignored');
});

S.test('laneEnd reads the worktree diff and completes for every read reason', async () => {
  const { db, store } = popenStore.openPolicyStore();
  const base = S.endDeps(store, db);
  const started = await S.startProgram({ callerSessionId: 'sess-em', slug: 'prog-alpha' }, base);
  const diff = popenStore.sourceHunk('src/x.js', ['const re = /foo/g;', 'const t = setTimeout(run, 10);']);
  const gitLane = popenStore.makeLane(store, started, 'lane-git', JSON.stringify({ workspace: { kind: 'git', path: '/lane/wt' } }));
  const gitDeps = { ...base, runGit: async (args) => (args[0] === 'merge-base' ? 'abc1234' : diff) };
  assert.ok((await S.laneEnd({ callerSessionId: 'sess-em', ticketId: gitLane.ticket_id, outcome: 'stopped' }, gitDeps)).ok);
  const sig = S.laneSignals(db, gitLane.ticket_id);
  assert.deepEqual({ read: sig.read, matcher: sig.matcher, timer_retry: sig.timer_retry, files: sig.files }, { read: 'ok', matcher: 1, timer_retry: 1, files: 1 });
  const folder = popenStore.makeLane(store, started, 'lane-folder');
  const broken = popenStore.makeLane(store, started, 'lane-broken', JSON.stringify({ workspace: { kind: 'git', path: '/lane/broken' } }));
  const brokenDeps = { ...base, runGit: async () => { throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }); } };
  for (const [lane, deps, read] of [[folder, base, 'no_worktree'], [broken, brokenDeps, 'git_failed']]) {
    assert.ok((await S.laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'stopped' }, deps)).ok, `lane end completes (${read})`);
    assert.equal(S.laneSignals(db, lane.ticket_id).read, read);
  }
});

/* ------------------------------------------------------------------ *
 * OOM (main-heap): ONE lane's transcript read is BOUNDED — files, then total bytes
 * ------------------------------------------------------------------ */

// A production lane owned 1,104 worker transcripts (~3.3 GB of text). The old reader held every record
// of every transcript in ONE array and OOM'd the CTM main heap. The read now streams one file at a time,
// folds each record as it parses, and stops at LANE_TRANSCRIPT_MAX_FILES files OR
// LANE_TRANSCRIPT_TOTAL_BYTES bytes; both bounds are REPORTED, never silently dropped.
const OOM_MIB = 1024 * 1024;
const OOM_WORKERS = 300;
const OOM_REFUSAL = 'server_tool_unsupported: this route cannot run Anthropic server tools (web_search)';
const OOM_PAD = 'x'.repeat(4096);

/** Exactly `bytes` characters of synthetic JSONL: ONE valid record, padded to length (a prefix read). */
function oomJsonl(bytes) {
  const head = '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"';
  const tail = '"}]}}\n';
  const pad = Math.max(0, bytes - head.length - tail.length);
  const body = OOM_PAD.repeat(Math.ceil(pad / OOM_PAD.length)).slice(0, pad);
  return `${head}${body}${tail}`;
}

/** A lane whose TL session is the parent of `OOM_WORKERS` workers, each with one transcript path. */
async function oomWorld() {
  const w = await popenStore.world();
  w.db.exec('CREATE TABLE IF NOT EXISTS agent_sessions (ctm_session_id TEXT, jsonl_path TEXT)');
  const lane = popenStore.addLane(w, { slug: 'lane-oom', ctmSessionId: 'sess-tl-oom' });
  const insertSession = w.db.prepare('INSERT INTO agent_sessions (ctm_session_id, jsonl_path) VALUES (?, ?)');
  const insertWorker = w.db.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id, failure_json) VALUES (?, ?, ?)');
  insertSession.run('sess-tl-oom', '/tmp/lane-oom/tl.jsonl');
  for (let i = 0; i < OOM_WORKERS; i += 1) {
    insertWorker.run(`sess-oom-w-${i}`, 'sess-tl-oom', '');
    insertSession.run(`sess-oom-w-${i}`, `/tmp/lane-oom/w-${i}.jsonl`);
  }
  return { w, lane };
}

S.describe('OOM: a lane\'s transcript read is bounded (files + total bytes)', () => {
  S.test('300 workers: reads stop at LANE_TRANSCRIPT_MAX_FILES files, TL first, and the lane end still writes', async () => {
    const { w, lane } = await oomWorld();
    const reads = [];
    let returnedBytes = 0;
    const deps = {
      ...w.deps,
      readLanding: () => ({ landed: 0, failed: 0, canceled: 0, pending: 0 }),
      // The injected reader obeys the limit it is handed (the per-file cap, or what the budget left).
      readTranscriptText: async (file, limit) => {
        reads.push(file);
        const text = oomJsonl(typeof limit === 'number' && limit > 0 ? Math.min(limit, OOM_MIB) : OOM_MIB);
        returnedBytes += Buffer.byteLength(text, 'utf8');
        return text;
      },
    };
    const written = await S.recordLaneOutcome(lane.ticket_id, deps);
    assert.equal(written.ok, true, 'a bounded transcript read never fails the lane end');
    assert.ok(reads.length <= laneOutcome.LANE_TRANSCRIPT_MAX_FILES,
      `read ${reads.length} transcripts, cap ${laneOutcome.LANE_TRANSCRIPT_MAX_FILES}`);
    assert.equal(reads.length > 0, true, 'the lane\'s own transcript is still read');
    assert.equal(reads[0], '/tmp/lane-oom/tl.jsonl', 'the lane TL transcript is read FIRST');
    assert.ok(returnedBytes <= laneOutcome.LANE_TRANSCRIPT_TOTAL_BYTES,
      `read ${returnedBytes} bytes, budget ${laneOutcome.LANE_TRANSCRIPT_TOTAL_BYTES}`);
  });

  S.test('300 workers: the workers the SQL file cap never listed are reported as skipped', async () => {
    const { w, lane } = await oomWorld();
    const warns = [];
    const realWarn = console.warn;
    console.warn = (...args) => { warns.push(args.map(String).join(' ')); };
    let signals;
    try {
      signals = await laneOutcome.transcriptSignalsOf(
        { ctmSessionId: 'sess-tl-oom', ticketId: lane.ticket_id },
        { readTranscriptText: async (_file, limit) => oomJsonl(Math.min(limit, 4096)) },
        w.db,
      );
    } finally {
      console.warn = realWarn;
    }
    const cap = laneOutcome.LANE_TRANSCRIPT_MAX_FILES;
    assert.equal(signals.transcriptsRead, cap, 'exactly the file cap is read');
    assert.equal(signals.transcriptsSkipped, OOM_WORKERS + 1 - cap, 'every unlisted worker counts as skipped');
    assert.equal(signals.bounded, true, 'a lane cut by the file cap says so');
    assert.ok(warns.some((line) => line.includes(`skipped=${OOM_WORKERS + 1 - cap}`)), 'the skipped count is logged');
  });

  S.test('the default reader reads real files under a total-byte budget and reports the bound', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-outcome-oom-'));
    const dir = path.join(root, 'transcripts');
    fs.mkdirSync(dir, { recursive: true });
    const paths = [];
    for (let i = 0; i < 10; i += 1) {
      // File 0 carries the `is_error` tool_result the existing tests already read as a signal.
      const record = i === 0
        ? { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', is_error: true, content: OOM_REFUSAL }] } }
        : { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } };
      const file = path.join(dir, `t-${i}.jsonl`);
      fs.writeFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
      paths.push(file);
    }
    // A budget that fits the first two files whole and then cuts into the third.
    const budget = fs.statSync(paths[0]).size + fs.statSync(paths[1]).size + 20;
    const warns = [];
    const realWarn = console.warn;
    console.warn = (...args) => { warns.push(args.map(String).join(' ')); };
    let signals;
    try {
      signals = await laneOutcome.transcriptSignalsOf(
        { ctmSessionId: 'sess-tl-oom', ticketId: 'lane_oom_000000000001' },
        { readTranscriptPaths: () => paths, maxTotalTranscriptBytes: budget },
        null,
      );
    } finally {
      console.warn = realWarn;
    }
    assert.ok(signals, 'records were folded, so the reading is measured (never null)');
    assert.equal(signals.bounded, true, 'the byte budget cut the read');
    assert.ok(signals.bytesRead <= budget, `read ${signals.bytesRead} bytes, budget ${budget}`);
    assert.ok(signals.transcriptsRead < paths.length, 'not every file was read');
    assert.equal(signals.transcriptsRead + signals.transcriptsSkipped, paths.length, 'every path is read or skipped');
    assert.ok(signals.failureCodes.includes('tool_unsupported:WebSearch'), 'the TL file\'s error record is folded');
    assert.ok(warns.some((line) => line.includes('[program/lane-outcome] transcript read bounded')),
      'the bounded read is reported');
  });

  S.test('the streaming accumulator equals extractTranscriptSignals for a mixed record list', () => {
    const records = [
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'WebSearch', input: { query: 'x' } }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 210000 } } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', is_error: true, content: OOM_REFUSAL }] } },
      { type: 'system', subtype: 'api_error', error: 'API Error: 500 Internal Server Error' },
      null,
      'not a record',
    ];
    const acc = laneOutcome.createSignalAccumulator();
    for (const record of records) laneOutcome.foldTranscriptRecord(acc, record);
    assert.deepEqual(laneOutcome.finishSignals(acc), laneOutcome.extractTranscriptSignals(records));
    assert.deepEqual(laneOutcome.extractTranscriptSignals(records).failureCodes, ['api_error:500', 'tool_unsupported:WebSearch']);
    assert.deepEqual(laneOutcome.extractTranscriptSignals(records).needs, ['web_research', 'long_context']);
    assert.equal(laneOutcome.extractTranscriptSignals(records).maxContext, 210000);
  });
});
