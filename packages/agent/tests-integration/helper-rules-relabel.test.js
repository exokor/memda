'use strict';

// The one-time relabel + recovery pass, on a
// real brain database. The seed is deliberately the V1 shape — rows whose stored decision was
// derived by the v1 rule from a body it no longer keeps, so the facts it needs to be re-derived
// from have to be planted by hand — because that is exactly what the pass exists to repair: a
// mislabelled history cannot be corrected by writing new rows, only by recomputing the old ones.
//
// Integration tier: it boots the real module through tests/helpers/temp-brain-db.js (baseline +
// ensures), so the v2 columns and the `helper_rules.relabelled_to` watermark are the ones migration
// 101/its ensures entry produced. Never touches ~/.memda/data, never a port.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain');
const store = require('../lib/helper-rules/store');
const { RELABELLED_TO_KEY } = require('../brain/helper-rules-schema');
const { REASONS } = require('../lib/helper-rules/evaluate');
const { LABEL_VERSION } = require('../lib/helper-rules/label');
const { runDelegateFactsRefresh } = require('../lib/helper-rules/delegate-facts-refresh');

// The in-process shape of the refresh, composed here rather than exported by the module: the module
// deliberately keeps NO store edge (see delegate-facts-refresh.js's tail note) so the scheduler
// worker-job direct-write gate does not resolve lib/helper-rules/store.js into its module set.
const DEFAULT_SINCE_DAYS = 7;
const DEFAULT_LIMIT = 200;
function refreshInProcess(d, { fetchFacts, now = Date.now(), sinceDays = DEFAULT_SINCE_DAYS, limit = DEFAULT_LIMIT } = {}) {
  if (!d || typeof d.prepare !== 'function' || typeof fetchFacts !== 'function') {
    return { scanned: 0, fetched: 0, changed: 0, closed: 0, failed: 0, labels: {} };
  }
  return runDelegateFactsRefresh({
    candidates: store.delegateFactCandidates(d, { nowMs: now, sinceDays, limit }),
    fetchFacts,
    applyPatches: (plans) => store.applyDelegateFacts(d, { patches: plans }),
  });
}

const EXPLORE_CELL = 'explore|default|claude';
const WATCH_CELL = 'wait-watch|default|route-z';

// The facts the v1 rule never kept. A `report_ready` hand-off with 10 citations — what the
// v2 rule calls a hand-off, and what v1's body-counting read as a bare `fallback`.
const HANDOFF_FACTS = Object.freeze({
  terminal_status: 'report_ready',
  report_source: 'report',
  report_citation_rows: 10,
});

let dir;
let db;

test.before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-helper-rules-relabel-'));
  cloneDb(dir);
  db = brain.getDb();
});

test.after(() => {
  try { brain.closeDb(true); } catch { /* expected: the handle may already be closed by a failed initDb */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

function eventsFor(cellKey) {
  return db.prepare('SELECT * FROM helper_rule_events WHERE cell_key = ? ORDER BY id').all(cellKey);
}

/** The pre-recovery state: an empty record and the v1 watermark, as a just-upgraded brain. */
function resetToRoundOneRecord() {
  db.exec('DELETE FROM helper_outcomes; DELETE FROM helper_rule_cells; DELETE FROM helper_rule_events;');
  db.prepare('UPDATE kv_store SET value = ? WHERE key = ?').run('1', RELABELLED_TO_KEY);
  assert.equal(store.readRelabelledTo(db), 1);
}

const INSERT_ROW = `
  INSERT INTO helper_outcomes
    (id, cell_key, kind, seq, label, decision, helper_usd, lead_usd, seconds_to_report, reread_rate,
     report_rows, grade_json, worker_id, facts_json, label_version)
  VALUES (?, ?, 'explore', ?, NULL, ?, NULL, NULL, NULL, NULL, ?, NULL, NULL, ?, 1)
`;

/**
 * Seed, exactly: one explore cell, off on the evaluator's v1 reason, and 20 rows —
 * 5 hand-offs plus 15 v1 fallbacks of which 12 carry facts (the ones the pass can repair) and
 * 3 carry none.
 */
function seedDemotedExploreCell({ veto = 0 } = {}) {
  db.prepare(`
    INSERT INTO helper_rule_cells (cell_key, kind, state, user_veto, metrics_json, state_changed_at)
    VALUES (?, 'explore', 'off', ?, NULL, datetime('now'))
  `).run(EXPLORE_CELL, veto);
  db.prepare('INSERT INTO helper_rule_events (cell_key, from_state, to_state, reason, evidence_json) VALUES (?, ?, ?, ?, ?)')
    .run(EXPLORE_CELL, 'on', 'off', REASONS.EXPLORE_FALLBACK_ABOVE, '{}');

  const insert = db.prepare(INSERT_ROW);
  let seq = 0;
  for (let i = 0; i < 5; i += 1) {
    seq += 1;
    insert.run(`v1-handoff-${i}`, EXPLORE_CELL, seq, 'handoff', 10, JSON.stringify(HANDOFF_FACTS));
  }
  for (let i = 0; i < 12; i += 1) {
    seq += 1;
    insert.run(`v1-fallback-facts-${i}`, EXPLORE_CELL, seq, 'fallback', 0, JSON.stringify(HANDOFF_FACTS));
  }
  for (let i = 0; i < 3; i += 1) {
    seq += 1;
    insert.run(`v1-fallback-nofacts-${i}`, EXPLORE_CELL, seq, 'fallback', 0, null);
  }
  return seq;
}

function decisionsByIdFor(cellKey) {
  return db.prepare('SELECT id, decision, report_rows, label_version FROM helper_outcomes WHERE cell_key = ? ORDER BY seq')
    .all(cellKey);
}

test('relabel recomputes the fact-carrying rows and the one-time recovery returns the demoted cell to on', () => {
  resetToRoundOneRecord();
  assert.equal(seedDemotedExploreCell(), 20);

  const result = store.relabel(db);
  assert.equal(result.scanned, 17, 'only the rows that kept their facts are candidates');
  assert.equal(result.relabelled, 12, 'the 12 repairable rows are the ones that actually changed');
  assert.equal(result.unmeasured, 3, 'the 3 factless non-open rows are no measurement at all');
  assert.deepEqual(result.cells_reset, [EXPLORE_CELL]);

  const rows = decisionsByIdFor(EXPLORE_CELL);
  const repaired = rows.filter((row) => row.id.startsWith('v1-fallback-facts-'));
  assert.equal(repaired.length, 12);
  for (const row of repaired) {
    assert.equal(row.decision, 'handoff', `${row.id} must be re-derived as a hand-off`);
    assert.equal(row.report_rows, 10);
    assert.equal(row.label_version, LABEL_VERSION, 'the recomputed row carries the current stamp');
  }
  const untouched = rows.filter((row) => row.id.startsWith('v1-fallback-nofacts-'));
  assert.equal(untouched.length, 3);
  for (const row of untouched) {
    assert.equal(row.decision, 'fallback', `${row.id} has no facts — the rule forbids rewriting it`);
    assert.equal(row.report_rows, 0);
    assert.equal(row.label_version, 1, 'a factless row keeps its v1 version');
  }
  const handoffs = rows.filter((row) => row.id.startsWith('v1-handoff-'));
  assert.equal(handoffs.length, 5);
  for (const row of handoffs) {
    assert.equal(row.decision, 'handoff', `${row.id} recomputes to what it already was`);
    assert.equal(row.label_version, LABEL_VERSION, 'a recomputed row is stamped even when its decision did not move');
  }

  const events = eventsFor(EXPLORE_CELL);
  assert.equal(events.length, 2, 'the seed demotion plus exactly one audit row');
  const reset = events.at(-1);
  assert.equal(reset.from_state, 'off');
  assert.equal(reset.to_state, 'on');
  assert.equal(reset.reason, REASONS.LABEL_V2_RESET);
  assert.deepEqual(JSON.parse(reset.evidence_json), {
    relabelled: 12,
    unmeasured: 3,
    previous_reason: REASONS.EXPLORE_FALLBACK_ABOVE,
  });

  // Back on: the v2 window of the repaired cell is 17 measured hand-offs; the 3 factless v1
  // fallbacks keep their v1 label as evidence but measure nothing, so the rate is 0.
  assert.equal(store.readCellState(db, EXPLORE_CELL), 'on');
  const metrics = JSON.parse(store.readCell(db, EXPLORE_CELL).metrics_json);
  assert.equal(metrics.closed, 17);
  assert.equal(metrics.unmeasured, 3);
  assert.equal(metrics.fallback, 0);
  assert.equal(metrics.fallback_rate, 0);
  assert.equal(metrics.measurable, true);
  assert.equal(metrics.measurable, true);
});

test('a vetoed explore cell and a wait-watch cell are never reset by the recovery pass', () => {
  resetToRoundOneRecord();
  seedDemotedExploreCell({ veto: 1 });
  // A wait-watch cell off on its own reason — outside the explore demotion set, and never the
  // recovery pass's business either way.
  db.prepare(`
    INSERT INTO helper_rule_cells (cell_key, kind, state, user_veto, metrics_json, state_changed_at)
    VALUES (?, 'wait-watch', 'off', 0, NULL, datetime('now'))
  `).run(WATCH_CELL);
  db.prepare('INSERT INTO helper_rule_events (cell_key, from_state, to_state, reason, evidence_json) VALUES (?, ?, ?, ?, ?)')
    .run(WATCH_CELL, 'on', 'off', REASONS.WATCH_PRECISION_BELOW, '{}');

  const result = store.relabel(db);
  assert.equal(result.relabelled, 12, 'the rows are recomputed either way — the veto is on the CELL');
  assert.deepEqual(result.cells_reset, []);
  assert.equal(store.readCellState(db, EXPLORE_CELL), 'off', 'a user veto is never overridden');
  assert.equal(store.readCellState(db, WATCH_CELL), 'off');
  assert.equal(eventsFor(EXPLORE_CELL).length, 1, 'no label_v2_reset row for a vetoed cell');
  assert.equal(eventsFor(WATCH_CELL).length, 1, 'no label_v2_reset row for a wait-watch cell');
  assert.equal(eventsFor(EXPLORE_CELL).at(-1).reason, REASONS.EXPLORE_FALLBACK_ABOVE);
});

test('a second relabel is a no-op, and the watermark keeps the recovery from running twice', () => {
  resetToRoundOneRecord();
  seedDemotedExploreCell();

  const first = store.relabel(db);
  assert.equal(first.relabelled, 12);
  assert.deepEqual(first.cells_reset, [EXPLORE_CELL]);
  assert.equal(store.readRelabelledTo(db), LABEL_VERSION, 'the watermark advances to the label version this pass ran for');

  const second = store.relabel(db);
  assert.equal(second.scanned, 0);
  assert.equal(second.relabelled, 0);
  assert.deepEqual(second.cells_reset, []);
  assert.equal(eventsFor(EXPLORE_CELL).length, 2, 'the second run adds no audit row');

  // And it is a no-op on a brain whose watermark is already current even when it is called with
  // an explicit target at all — the daily tick relies on exactly this.
  const third = store.relabel(db, { to: LABEL_VERSION });
  assert.equal(third.relabelled, 0);
  assert.deepEqual(third.cells_reset, []);
});

// The live brain's shape: every v1 row is FACTLESS -- the facts_json
// column did not exist when they were written -- so relabel can recompute none of them. The reset
// must still stick: the evaluator reads a factless v1 row as unmeasured, so the 15 stale
// `fallback` labels that demoted the cell cannot demote it again, and the cell collects instead.
test('live shape: an all-factless v1 window is reset to on and stays on (collecting), never re-demoted by its v1 labels', () => {
  resetToRoundOneRecord();
  db.prepare(`
    INSERT INTO helper_rule_cells (cell_key, kind, state, user_veto, metrics_json, state_changed_at)
    VALUES (?, 'explore', 'off', 0, NULL, datetime('now'))
  `).run(EXPLORE_CELL);
  db.prepare('INSERT INTO helper_rule_events (cell_key, from_state, to_state, reason, evidence_json) VALUES (?, ?, ?, ?, ?)')
    .run(EXPLORE_CELL, 'on', 'off', REASONS.EXPLORE_FALLBACK_ABOVE, '{}');
  const insert = db.prepare(INSERT_ROW);
  for (let i = 0; i < 20; i += 1) {
    insert.run(`live-v1-${i}`, EXPLORE_CELL, i + 1, i < 15 ? 'fallback' : 'handoff', i < 15 ? 0 : 12, null);
  }

  const result = store.relabel(db);
  assert.equal(result.relabelled, 0, 'no factless row is rewritten');
  assert.deepEqual(result.cells_reset, [EXPLORE_CELL]);

  const cell = store.readCell(db, EXPLORE_CELL);
  assert.equal(cell.state, 'on', 'the v1 fallback labels cannot re-demote the reset cell');
  const metrics = JSON.parse(cell.metrics_json);
  assert.equal(metrics.closed, 0);
  assert.equal(metrics.unmeasured, 20);
  assert.equal(metrics.measurable, false);
  assert.equal(metrics.collecting, true);
  const decisions = decisionsByIdFor(EXPLORE_CELL);
  assert.equal(decisions.filter((row) => row.decision === 'fallback').length, 15, 'the v1 rows stay as evidence, unedited');
  assert.ok(decisions.every((row) => row.label_version === 1));
});

// --- The delegate row's own rule, over frozen facts ---

const DELEGATE_CELL = 'delegate|implement|route-z:model-z';

/**
 * One delegate row as the worker opens it: the seven route/task columns, the worker id, and the facts
 * literal. `label_version` is a parameter because the whole point of this pass is a row written by an
 * OLDER rule — its stored label is a v2 label, and only relabel may move it.
 */
function seedDelegateRow({ id, workerId = id, facts, label = 'accepted', decision = label, labelVersion = 1, landed = null }) {
  db.prepare(`
    INSERT INTO helper_outcomes
      (id, cell_key, kind, seq, label, decision, helper_usd, report_rows, worker_id, facts_json,
       label_version, route, model, agent, worker_profile, task_class, task_size, task_risk, landed)
    VALUES
      (?, ?, 'delegate', (SELECT COALESCE(MAX(seq), 0) + 1 FROM helper_outcomes WHERE cell_key = ?),
       ?, ?, 0.25, 4, ?, ?, ?, 'route-z', 'model-z', 'claude', 'implementation', 'implement', 'M', 'low', ?)
  `).run(id, DELEGATE_CELL, DELEGATE_CELL, label, decision, workerId, JSON.stringify(facts), labelVersion, landed);
}

function delegateRowFor(workerId) {
  return db.prepare('SELECT * FROM helper_outcomes WHERE kind = \'delegate\' AND worker_id = ? ORDER BY seq DESC LIMIT 1').get(workerId);
}

/** A v3 accepted delegate: report_ready, generation 1, and a KNOWN zero overlap. */
function acceptedFacts(overrides = {}) {
  return {
    terminal_status: 'report_ready',
    report_source: 'report',
    report_citation_rows: 4,
    generation: 1,
    touched_paths_n: 2,
    lead_edits_after_terminal_n: 0,
    lead_edits_overlap_n: 0,
    landing: null,
    opened_at: 1770000000000,
    terminal_at: 1770000600000,
    ...overrides,
  };
}

test('relabel recomputes a v2 delegate row from its frozen facts and never rewrites facts_json', () => {
  resetToRoundOneRecord();
  // The row a v2 rule wrote: its stored label says `accepted`, but the facts say generation 2 —
  // which is what the evaluator has always called `reworked`. Only the label may move.
  seedDelegateRow({ id: 'd-relabel-1', workerId: 'w-relabel-1', facts: acceptedFacts({ generation: 2 }), labelVersion: 2 });
  const frozen = db.prepare('SELECT facts_json FROM helper_outcomes WHERE id = ?').get('d-relabel-1').facts_json;

  const result = store.relabel(db);
  assert.equal(result.scanned, 1, 'the delegate row is a candidate (its version is behind)');
  assert.equal(result.relabelled, 1, 'and its v3 label differs from the v2 one it carried');

  const row = delegateRowFor('w-relabel-1');
  assert.equal(row.label, 'reworked');
  assert.equal(row.decision, 'reworked', 'decision stays in step with label for the older readers');
  assert.equal(row.label_version, LABEL_VERSION);
  assert.equal(row.facts_json, frozen, 'the facts are frozen — relabel reads them, never writes them');

  // Idempotent: the recomputed row is no longer a candidate.
  const second = store.relabel(db);
  assert.equal(second.scanned, 0);
  assert.equal(second.relabelled, 0);
  assert.equal(db.prepare('SELECT facts_json FROM helper_outcomes WHERE id = ?').get('d-relabel-1').facts_json, frozen);
});

test('updateDelegateFacts flips an accepted delegate row to redone once the lead edited a touched path', () => {
  resetToRoundOneRecord();
  seedDelegateRow({ id: 'd-facts-1', workerId: 'w-facts-1', facts: acceptedFacts(), labelVersion: LABEL_VERSION });
  assert.equal(delegateRowFor('w-facts-1').label, 'accepted', 'the fixture starts as a measured accepted launch');

  const applied = store.updateDelegateFacts(db, 'w-facts-1', { lead_edits_after_terminal_n: 3, lead_edits_overlap_n: 1 });
  // The result also carries the recomputed program verdict (lead_edits_overlap_n > 0 -> fail).
  const { verdict: redoneVerdict, ...appliedRest } = applied;
  assert.deepEqual(appliedRest, { changed: true, label: 'redone', landed: null, found: true });
  assert.equal(redoneVerdict.verdict, 'fail');
  assert.equal(redoneVerdict.version, 1);

  const row = delegateRowFor('w-facts-1');
  assert.equal(row.label, 'redone');
  assert.equal(row.decision, 'redone');
  assert.equal(row.label_version, LABEL_VERSION, 'the refreshed row carries the current stamp');
  const facts = JSON.parse(row.facts_json);
  assert.equal(facts.lead_edits_overlap_n, 1);
  assert.equal(facts.lead_edits_after_terminal_n, 3);
  assert.equal(facts.touched_paths_n, 2, 'a field the patch did not name is untouched');
  assert.equal(facts.report_citation_rows, 4, 'and the frozen rest of the literal survives the merge');

  // The same patch twice is a no-op — the daily tick may re-fetch a worker it already refreshed.
  assert.deepEqual(store.updateDelegateFacts(db, 'w-facts-1', { lead_edits_overlap_n: 1 }), {
    changed: false, label: 'redone', landed: null, found: true,
  });
  // A worker with no stored row is a tolerated race, never a throw.
  assert.deepEqual(store.updateDelegateFacts(db, 'w-nobody', { lead_edits_overlap_n: 1 }), {
    changed: false, label: null, landed: null, found: false,
  });
});

test('updateDelegateFacts sets landed only for a job that landed inside the 48 h window', () => {
  resetToRoundOneRecord();
  const terminalAt = 1770000600000;
  seedDelegateRow({ id: 'd-land-1', workerId: 'w-land-1', facts: acceptedFacts({ terminal_at: terminalAt }), labelVersion: LABEL_VERSION });
  seedDelegateRow({ id: 'd-land-2', workerId: 'w-land-2', facts: acceptedFacts({ terminal_at: terminalAt }), labelVersion: LABEL_VERSION });
  seedDelegateRow({ id: 'd-land-3', workerId: 'w-land-3', facts: acceptedFacts({ terminal_at: terminalAt }), labelVersion: LABEL_VERSION });

  // Landed 10 minutes after the worker finished: this launch landed.
  const landed = store.updateDelegateFacts(db, 'w-land-1', {
    landing: { job_id: 'job-1', state: 'landed', verdict: 'ok', tip: 'abc123', landed_at: terminalAt + 600_000 },
  });
  const { verdict: landedVerdict, ...landedRest } = landed;
  assert.deepEqual(landedRest, { changed: true, label: 'accepted', landed: 1, found: true });
  assert.equal(landedVerdict.version, 1);
  assert.equal(delegateRowFor('w-land-1').landed, 1);

  // A landing record that does not say `landed` is a measured zero, not an unknown.
  const rejected = store.updateDelegateFacts(db, 'w-land-2', {
    landing: { job_id: 'job-2', state: 'rejected', verdict: 'conflict', tip: null, landed_at: null },
  });
  assert.equal(rejected.landed, 0);
  assert.equal(delegateRowFor('w-land-2').landed, 0);

  // 49 h later is outside the window: the next day's landing is somebody else's change.
  const late = store.updateDelegateFacts(db, 'w-land-3', {
    landing: { job_id: 'job-3', state: 'landed', verdict: 'ok', tip: 'def456', landed_at: terminalAt + 49 * 60 * 60 * 1000 },
  });
  assert.equal(late.landed, 0);
  assert.equal(delegateRowFor('w-land-3').landed, 0);
});

test('delegate-facts-refresh: the stub fetcher answers one worker, 404s the next and throws for the third — nothing escapes the tick', async () => {
  resetToRoundOneRecord();
  const now = 1770000700000;
  const terminalAt = now - 60_000;
  seedDelegateRow({ id: 'd-refresh-1', workerId: 'w-refresh-ok', facts: acceptedFacts({ terminal_at: terminalAt }), labelVersion: LABEL_VERSION });
  seedDelegateRow({ id: 'd-refresh-2', workerId: 'w-refresh-404', facts: acceptedFacts({ terminal_at: terminalAt }), labelVersion: LABEL_VERSION });
  seedDelegateRow({ id: 'd-refresh-3', workerId: 'w-refresh-boom', facts: acceptedFacts({ terminal_at: terminalAt }), labelVersion: LABEL_VERSION });

  const asked = [];
  const fetchFacts = async (workerId) => {
    asked.push(workerId);
    if (workerId === 'w-refresh-ok') {
      return {
        ok: true,
        touched_paths_n: 4,
        touched_paths_sha: 'cafe',
        lead_edits_after_terminal_n: 1,
        lead_edits_overlap_n: 1,
        landing: { job_id: 'job-1', state: 'landed', verdict: 'ok', tip: 'abc123', landed_at: terminalAt + 60_000 },
      };
    }
    if (workerId === 'w-refresh-404') throw new Error('worker_unknown');
    throw new Error('socket hang up');
  };

  const summary = await refreshInProcess(db, { updateFacts: store.updateDelegateFacts, fetchFacts, now });
  assert.equal(summary.scanned, 3);
  assert.equal(summary.fetched, 1);
  assert.equal(summary.changed, 1);
  assert.equal(summary.failed, 2, 'a 404 and a transport error both count as "the facts did not change"');
  assert.deepEqual(summary.labels, { redone: 1 }, 'the answered worker moved accepted -> redone');

  const row = delegateRowFor('w-refresh-ok');
  assert.equal(row.label, 'redone');
  assert.equal(row.landed, 1);
  assert.equal(row.label_version, LABEL_VERSION);
  const facts = JSON.parse(row.facts_json);
  assert.equal(facts.touched_paths_sha, 'cafe');
  assert.equal(facts.lead_edits_after_terminal_n, 1);
  // A worker CTM could not answer for keeps exactly the facts it had.
  assert.deepEqual(JSON.parse(delegateRowFor('w-refresh-404').facts_json), acceptedFacts({ terminal_at: terminalAt }));
  assert.equal(delegateRowFor('w-refresh-boom').label, 'accepted');

  // Every candidate is asked about exactly once, and the row that WAS answered is never asked again.
  assert.deepEqual(asked.sort(), ['w-refresh-404', 'w-refresh-boom', 'w-refresh-ok']);
  const askedAgain = [];
  const again = await refreshInProcess(db, {
    updateFacts: store.updateDelegateFacts,
    fetchFacts: async (workerId) => { askedAgain.push(workerId); throw new Error('still unknown'); },
    now,
  });
  assert.deepEqual(askedAgain.sort(), ['w-refresh-404', 'w-refresh-boom'], 'a refreshed row is not fetched again');
  assert.equal(again.scanned, 2);
  assert.equal(again.fetched, 0);
  assert.equal(again.failed, 2);
  assert.equal(again.changed, 0);

  // A missing fetcher or a bare handle is an empty tick, never a throw.
  assert.deepEqual(await refreshInProcess(db, {}), { scanned: 0, fetched: 0, changed: 0, closed: 0, failed: 0, labels: {} });
  assert.deepEqual(await refreshInProcess(null, { fetchFacts }), { scanned: 0, fetched: 0, changed: 0, closed: 0, failed: 0, labels: {} });
});

// ---------------------------------------------------------------------------------------------
// The CTM fetch moved OUT of the brain owner, and the refresh reconciles the
// still-OPEN delegate rows CTM knows are terminal.
// ---------------------------------------------------------------------------------------------

test('the owner-side daily tick fetches NOTHING and returns the rows to visit', async () => {
  resetToRoundOneRecord();
  const now = 1770000700000;
  seedDelegateRow({
    id: 'd-owner-1',
    workerId: 'w-owner-1',
    facts: acceptedFacts({ terminal_at: now - 60_000 }),
    labelVersion: LABEL_VERSION,
  });

  let calls = 0;
  const tick = await store.dailyTick(db, { fetchFacts: async () => { calls += 1; return { ok: true }; }, nowMs: now });
  // The tick runs inside the brain owner: no CTM credential, and its work queue runs ONE op at a
  // time, so `limit` sequential HTTP calls here would hold every other brain write for minutes.
  assert.equal(calls, 0, 'the in-owner tick must not call the CTM fetcher');
  assert.equal(tick.delegate_refresh, undefined, 'the old in-owner refresh result is gone');
  assert.deepEqual(tick.delegate_candidates.closed, ['w-owner-1'], 'the tick hands the caller the rows to fetch');
});

test('review: the refresh closes an OPEN delegate row CTM reports terminal, and leaves the running one open', async () => {
  resetToRoundOneRecord();
  const now = 1770000800000;
  const terminalAt = now - 30_000;
  // The as-opened shape: opening facts only. The observation-triggered close (lead-call-hook) never saw
  // this worker finish, so the row would keep only these forever without the reconcile.
  seedDelegateRow({
    id: 'd-open-1',
    workerId: 'w-open-1',
    label: null,
    decision: 'open',
    labelVersion: 1,
    facts: { opened_at: now - 120_000, harness: 'codex', brief_path: '/tmp/brief.md' },
  });
  seedDelegateRow({
    id: 'd-open-2',
    workerId: 'w-open-2',
    label: null,
    decision: 'open',
    labelVersion: 1,
    facts: { opened_at: now - 120_000, harness: 'codex' },
  });

  const fetchFacts = async (workerId) => {
    if (workerId === 'w-open-1') {
      return {
        ok: true,
        terminal_at: new Date(terminalAt).toISOString(),
        terminal_status: 'report_ready',
        generation: 1,
        touched_paths_n: 2,
        touched_paths_sha: 'aa11',
        lead_edits_after_terminal_n: 0,
        lead_edits_overlap_n: 0,
        landing: null,
      };
    }
    // CTM knows the worker, but it has not finished: no honest terminal to close on.
    return {
      ok: true,
      terminal_at: null,
      terminal_status: null,
      generation: 1,
      touched_paths_n: null,
      touched_paths_sha: null,
      lead_edits_after_terminal_n: null,
      lead_edits_overlap_n: null,
      landing: null,
    };
  };

  const summary = await refreshInProcess(db, { updateFacts: store.updateDelegateFacts, fetchFacts, now });
  assert.equal(summary.scanned, 2, 'both open rows were asked about');
  assert.equal(summary.fetched, 2);
  assert.equal(summary.closed, 1, 'exactly the terminal worker was closed');

  const closedRow = delegateRowFor('w-open-1');
  assert.equal(closedRow.decision, 'accepted', 'the closed row carries the derived label');
  assert.equal(closedRow.label, 'accepted');
  assert.equal(closedRow.label_version, LABEL_VERSION);
  const closedFacts = JSON.parse(closedRow.facts_json);
  assert.equal(closedFacts.terminal_status, 'report_ready', 'the terminal facts the close wrote');
  assert.equal(closedFacts.terminal_at, terminalAt);
  assert.equal(closedFacts.touched_paths_n, 2, 'the CTM patch was applied on top of the close');
  assert.equal(closedFacts.lead_edits_overlap_n, 0);

  const stillOpen = delegateRowFor('w-open-2');
  assert.equal(stillOpen.decision, 'open', 'a worker CTM reports as running keeps its row open');
  assert.equal(JSON.parse(stillOpen.facts_json).terminal_status, undefined);
});

test('sinceDays/limit reach the candidate query, for both buckets', () => {
  resetToRoundOneRecord();
  const now = 1770000900000;
  const recent = now - 2 * 24 * 60 * 60 * 1000;
  const old = now - 30 * 24 * 60 * 60 * 1000;
  seedDelegateRow({ id: 'd-win-1', workerId: 'w-win-recent', facts: acceptedFacts({ terminal_at: recent }), labelVersion: LABEL_VERSION });
  seedDelegateRow({ id: 'd-win-2', workerId: 'w-win-old', facts: acceptedFacts({ terminal_at: old }), labelVersion: LABEL_VERSION });
  seedDelegateRow({
    id: 'd-win-3',
    workerId: 'w-win-open',
    label: null,
    decision: 'open',
    labelVersion: 1,
    facts: { opened_at: old, harness: 'codex' },
  });

  // The default 7-day window: only the closed row inside it, and no OPEN row (its opened_at is 30
  // days back) -- the backfill proves the two buckets are filtered by their own timestamp.
  assert.deepEqual(store.delegateFactCandidates(db, { nowMs: now, sinceDays: 7, limit: 200 }), {
    closed: ['w-win-recent'],
    open: [],
  });
  // A wider window is the bounded backfill: the older closed row and the old OPEN row both appear.
  const wide = store.delegateFactCandidates(db, { nowMs: now, sinceDays: 60, limit: 200 });
  assert.deepEqual(wide.closed, ['w-win-old', 'w-win-recent'], 'seq DESC: the newest ROW first, whatever its terminal date');
  assert.deepEqual(wide.open.map((row) => row.worker_id), ['w-win-open']);
  assert.equal(wide.open[0].opened_at, old);
  // `limit` bounds each bucket.
  assert.equal(store.delegateFactCandidates(db, { nowMs: now, sinceDays: 60, limit: 1 }).closed.length, 1);
  assert.equal(store.delegateFactCandidates(db, { nowMs: now, sinceDays: 60, limit: 1 }).open.length, 1);
});

test('runDelegateFactsRefresh fetches in the caller and sends ONE patch batch back', async () => {
  const seen = [];
  const applied = [];
  const summary = await runDelegateFactsRefresh({
    candidates: { closed: ['w-c1', 'w-c2'], open: [{ worker_id: 'w-o1' }] },
    fetchFacts: async (workerId) => {
      seen.push(workerId);
      if (workerId === 'w-c2') throw new Error('socket hang up');
      if (workerId === 'w-o1') {
        return { ok: true, terminal_status: 'exited', terminal_at: '2026-02-02T00:00:00.000Z', generation: 2 };
      }
      return { ok: true, touched_paths_n: 1, touched_paths_sha: 'x', lead_edits_after_terminal_n: 0, lead_edits_overlap_n: 0, landing: null };
    },
    applyPatches: async (plans) => {
      applied.push(...plans);
      return { changed: 2, closed: 1, labels: { redone: 1, exited: 1 } };
    },
  });

  assert.deepEqual(seen, ['w-c1', 'w-c2', 'w-o1'], 'every candidate is asked about once, in bucket order');
  assert.deepEqual(applied.map((plan) => plan.worker_id), ['w-c1', 'w-o1'], 'one write call, and the failed fetch is not in it');
  assert.deepEqual(applied[1].facts, { terminal_status: 'exited', terminal_at: Date.parse('2026-02-02T00:00:00.000Z') });
  assert.equal(applied[1].generation, 2, 'the resume depth travels with the close');
  assert.deepEqual(summary, {
    scanned: 3,
    fetched: 2,
    changed: 2,
    closed: 1,
    failed: 1,
    labels: { redone: 1, exited: 1 },
  });
  // A caller with no owner write or no fetcher gets an empty pass, never a throw.
  assert.deepEqual(await runDelegateFactsRefresh({}), { scanned: 0, fetched: 0, changed: 0, closed: 0, failed: 0, labels: {} });
});
