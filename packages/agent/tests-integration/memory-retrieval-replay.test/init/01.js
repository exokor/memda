'use strict';
const S = require('../state');
const psearchStub = require('../parts/01-search-stub');
const assert = require('node:assert/strict');
const NOTE_1 = 'box-a:note-1';
const NOTE_2 = 'box-a:note-2';
const NOTE_3 = 'box-a:note-3';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const BASE_MS = 1_700_000_000_000;
const REPO = 'syn-repo';
const NOTE_ID = 'syn-note-tabs';
const NOTE_BODY = 'This repository indents with tabs.';
const crypto = require('node:crypto');



// bin/memory-retrieval-replay.js — the offline arm replay and its context-width sweep. An arm table
// (lexical vs planner, a BLIND judge over both arms' notes) on a FIXTURE brain built here (made-up ids `box-a`/`sess-1`); `--sweep` prints arm-R precision, yield and planner latency per
// context width (0, 2000, 4000, 8000). Hermetic: the brain is an in-memory fixture (no live file); the search and the model completion are FAKE seams — the planner (`memory-planner.planMemory`)
// runs for real, but its `complete` is injected, so NO provider is ever contacted.

{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; S.before = __split_t.before; S.after = __split_t.after; } 

S.replay = require('../../../bin/memory-retrieval-replay');

// ── the fixture world: two notes, one prompt, made-up ids ─────────────────────────────────────────
   S.NOTE_TEXT = {
  [NOTE_1]: 'Deploy window is Tuesday 09:00 UTC.', [NOTE_2]: 'Rebase keeps the history linear.',
  [NOTE_3]: 'Zebra stripes are recorded in the release lane.', };

S.RECORDS = [{ receipt_id: 'rcpt-r1', session_id: 'sess-1', prompt: 'what is the deploy window', context: 'earlier turn about the deploy',
  arm_a_note_ids: [NOTE_1], }];

S.SCOPE = { session_id: 'sess-1', remote_caller: false, native_memory: { version: 1, bindings: [] } };

S.noteText = (id) => (id in S.NOTE_TEXT ? S.NOTE_TEXT[id] : null);
S.describe('runArms reproduces the lexical-vs-planner arm table on a fixture brain', () => {
  S.it('scores both arms against one blind judge pass', async () => {
    const search = psearchStub.searchStub((q) => (q.includes('deploy') ? [NOTE_1, NOTE_2] : q.includes('rebase') ? [NOTE_2, NOTE_3] : []));
    const complete = psearchStub.fakeComplete(); const table = await S.replay.runArms({
      brain: {}, records: S.RECORDS, search, complete, noteText: S.noteText, judgeModel: 'judge-fixture', contextChars: 4000, scopeFor: () => S.SCOPE, });
    assert.equal(table.prompts, 1); assert.equal(table.lexical.pairs, 2, 'the raw prompt matched two notes'); assert.equal(table.lexical.judged, 2); assert.equal(table.lexical.relevant, 1);
    assert.equal(table.lexical.precision_relevant, 50); assert.equal(table.lexical.precision_relevant_or_partial, 100); assert.equal(table.lexical.noise_share, 0);
    assert.equal(table.planner.pairs, 2, 'the planner query matched two notes'); assert.equal(table.planner.relevant, 1); assert.equal(table.planner.kept_per_prompt, 2);
    // One planner gate call and one judge call, both through the injected seam.
    assert.equal(complete.calls.length, 2); assert.equal(table.per_record[0].plan_outcome, 'planned');
    assert.deepEqual(table.per_record[0].planner_ids.sort(), [NOTE_1, NOTE_2].sort()); assert.equal(table.per_record[0].judge_error, null);
  });
  S.it('an abstaining planner yields zero picks for that prompt', async () => {
    const search = psearchStub.searchStub((q) => (q.includes('deploy') ? [NOTE_1, NOTE_2] : []));
    const complete = psearchStub.fakeComplete({ gate: { need_memory: false, queries: [] } }); const table = await S.replay.runArms({
      brain: {}, records: S.RECORDS, search, complete, noteText: S.noteText, judgeModel: null, contextChars: 0, scopeFor: () => S.SCOPE, });
    assert.equal(table.planner.pairs, 0); assert.equal(table.planner.kept_per_prompt, 0);
    assert.equal(table.lexical.pairs, 2, 'the lexical arm still runs'); assert.equal(table.per_record[0].plan_outcome, 'declined'); assert.equal(table.per_record[0].need_memory, false);
  });
  S.it('drops a note whose text is not in the brain from the judge card', async () => {
    const search = psearchStub.searchStub(() => [NOTE_1, 'box-a:absent']); const complete = psearchStub.fakeComplete();
    const table = await S.replay.runArms({
      brain: {}, records: S.RECORDS, search, complete, noteText: S.noteText, judgeModel: null, contextChars: 1000, scopeFor: () => S.SCOPE, });
    // Two distinct ids across both arms (NOTE_1, absent); the card carries only NOTE_1, so the judge
    // labels one and the absent id counts unjudged.
    assert.equal(table.lexical.pairs, 2); assert.equal(table.lexical.judged, 1); assert.equal(table.lexical.unjudged, 1);
  });
});
S.describe('the context-width sweep reports precision, yield and planner latency', () => { S.it('prints one row per setting', async () => {
    const search = psearchStub.searchStub((q) => (q.includes('deploy') ? [NOTE_1, NOTE_2] : [])); const complete = psearchStub.fakeComplete();
    const rows = await S.replay.sweep({
      brain: {}, records: S.RECORDS, search, complete, noteText: S.noteText, judgeModel: null, scopeFor: () => S.SCOPE, settings: [0, 2000, 4000, 8000], });
    assert.deepEqual(rows.map((r) => r.context_chars), [0, 2000, 4000, 8000]);
    for (const row of rows) { assert.equal(row.prompts, 1); assert.equal(row.planner_precision_relevant, 50);
      assert.equal(typeof row.planner_p95_ms, 'number'); assert.equal(row.planner_yield_per_prompt, 2);
    }
    const text = S.replay.formatSweep(rows);
    assert.match(text, /Arm-R context-width sweep/); assert.match(text, /8000/);
  });
});
S.describe('parseArgs + flag surface', () => { S.it('parses --brain/--ledger/--context-chars/--sweep/--out', () => {
    const opts = S.replay.parseArgs(['--brain', '/tmp/b.db', '--ledger', '/tmp/l.db', '--context-chars', '2000', '--sweep', '--out', '/tmp/o.txt']);
    assert.equal(opts.brain, '/tmp/b.db'); assert.equal(opts.ledger, '/tmp/l.db'); assert.equal(opts.contextChars, 2000); assert.equal(opts.sweep, true); assert.equal(opts.out, '/tmp/o.txt');
  });
  S.it('names the sweep widths verbatim', () => { assert.deepEqual(S.replay.SWEEP_CONTEXT_CHARS, [0, 2000, 4000, 8000]);
  });
});

// ── The memory-retrieval replay — the runner, corpora, metrics and statistics,
// over the REAL production path (turn gate, control-only policy, `executeRecall`, real recall store, real briefing)
// with only the two completions, the scope client, a no-op `brainWrite`, a null `readthrough` and the clock injected. ──────



S.runner = require('../../../eval/memory-replay/runner'); S.corpus = require('../../../eval/memory-replay/corpus');
S.metrics = require('../../../eval/memory-replay/metrics'); S.stats = require('../../../eval/memory-replay/stats');
S.agentMemoryTools = require('../../../lib/agent-memory-tools');
S.shownIdOf = (line) => { const match = /^- \[(\S+) r\d+\]/.exec(line); return match ? match[1] : null; }; // the delivered record's own id prefix

 // 2023-11-14T22:13:20Z — a fixed, invented epoch for the fixture

 S.PLAN_NOTE = {
  id: NOTE_ID, key: 'tabs-indentation', type: 'preference', scope_kind: 'repository', repository_id: REPO, created_at_ms: BASE_MS, summary: NOTE_BODY, body: NOTE_BODY, };
S.PLAN_TURN = {
  turn_key: 'syn-t1', session_key: 'syn-s1', ts_ms: BASE_MS + 10, prompt: 'Which indentation style should I use here, tabs or spaces?', client: 'claude', context_tail: null, prior_substantive_prompt: null, scope: { repository_id: REPO }, delivered_before: [], job_kind: null, };

// v3 verifier answers are POSITIONAL (`{"labels":[…]}`, one per shown `[i] <text>` line; no ids shown). The fixtures stay id-keyed:
// `positionalAnswer` maps each shown line back to its id via the delivered record's `- [<id> r<n>]` prefix; an id the answer omits is `irrelevant` (withheld).
S.shownLines = (card) => [...String(card).split('\nNOTES:\n').pop().matchAll(/^\[\d+\] (.*)$/gm)].map((match) => match[1]);
S.positionalAnswer = (card, notes, decisions = []) => { // `notes` stays in the signature for the call sites; the id is read off the shown record
  const labelById = new Map(decisions.map((entry) => [entry && entry.id, entry && entry.relevance]));
  return { content: JSON.stringify({ labels: S.shownLines(card).map((text) => labelById.get(S.shownIdOf(text)) || 'irrelevant') }) }; };
S.withholdAllStub = async (args) => ({ content: JSON.stringify({ labels: S.shownLines(args.messages[0].content).map(() => 'irrelevant') }) });
// The stub planner plans a query that matches the planted note; the stub verifier keeps that note.
S.planStub = async () => ({ content: JSON.stringify({ need_memory: true, queries: ['tabs indentation'] }) });
S.verifyStub = async (args) => S.positionalAnswer(args.messages[0].content, [S.PLAN_NOTE], [{ id: NOTE_ID, relevance: 'relevant' }]);
S.describe('replayTurn drives the REAL executeRecall (and the gate skips machine turns)', () => { let dir = null; let brain = null;
  S.before(async () => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-replay-runner-'));
    brain = await S.corpus.buildTempBrain(dir, { notes: [S.PLAN_NOTE], verdicts: [] });
  });
  S.after(() => S.closeBrain(brain));
  S.it('calls executeRecall exactly once per recalled turn, surface=automatic, and returns the planted note', async () => {
    const calls = []; const original = S.agentMemoryTools.executeRecall;
    S.agentMemoryTools.executeRecall = async (deps, args, context) => { calls.push({ args, context });
      return original(deps, args, context);
    };
    try { const result = await S.runner.replayTurn(S.PLAN_TURN, { brain, planComplete: S.planStub, verifyComplete: S.verifyStub });
      assert.equal(calls.length, 1, 'exactly one production executeRecall call'); assert.equal(calls[0].context.memoryTelemetry.surface, 'automatic'); assert.equal(result.gated, 'recalled');
      assert.equal(result.plan_outcome, 'planned'); assert.ok(result.injected_ids.includes(NOTE_ID), `the planted note must be injected: ${JSON.stringify(result.injected_ids)}`);
      // A `<task-notification>` prompt is a machine turn: gated `skipped`, and NO second call.
      const notification = { ...S.PLAN_TURN, turn_key: 'syn-t2', prompt: '<task-notification>worker finished</task-notification>' };
      const skipped = await S.runner.replayTurn(notification, { brain, planComplete: S.planStub, verifyComplete: S.verifyStub });
      assert.equal(skipped.gated, 'skipped'); assert.equal(skipped.reason, 'machine_turn');
      assert.deepEqual(skipped.injected_ids, []); assert.equal(calls.length, 1, 'the gate must not reach executeRecall'); assert.equal(skipped.scanned, null, 'a gated turn never recalls, so nothing is scanned');
    } finally { S.agentMemoryTools.executeRecall = original; }
  });
  S.it('substitutes a control-only prompt with the prior substantive prompt (the broker order)', async () => {
    const result = await S.runner.replayTurn( { ...S.PLAN_TURN, turn_key: 'syn-t3', prompt: 'ok, continue', prior_substantive_prompt: S.PLAN_TURN.prompt },
      { brain, planComplete: S.planStub, verifyComplete: S.verifyStub }, );
    assert.equal(result.gated, 'recalled'); assert.equal(result.query, S.PLAN_TURN.prompt); assert.ok(result.injected_ids.includes(NOTE_ID));
  });
  S.it("sends the broker code path's own request budget and the proved client", async () => {
    const calls = []; const original = S.agentMemoryTools.executeRecall;
    S.agentMemoryTools.executeRecall = async (deps, args, context) => { calls.push({ args, context });
      return original(deps, args, context);
    };
    try { await S.runner.replayTurn(S.PLAN_TURN, { brain, planComplete: S.planStub, verifyComplete: S.verifyStub });
      assert.equal(calls.length, 1);
      // Request fidelity (broker.js:1158-1163): `budget: recipe.requestBudget` — on the ordinary, non-owner-prose code path the exported RECALL_REQUEST_BUDGET — and `client: identity.client`.
      assert.equal(calls[0].args.budget, S.runner.RECALL_REQUEST_BUDGET); assert.equal(typeof calls[0].args.budget, 'number');
      assert.ok(calls[0].args.budget > 0); assert.equal(calls[0].args.client, S.PLAN_TURN.client);
    } finally { S.agentMemoryTools.executeRecall = original; }
  });
  S.it('counts NOTES only: a running-fact id rides in fact_ids, never in injected_ids', async () => {
    const NOTE_2 = 'syn-note-quotes'; const FACT_A = 'syn-fact-window';
    const FACT_B = 'syn-fact-branch'; const original = S.agentMemoryTools.executeRecall;
    // `included_ids` carries situation-fact ids as well as note ids (agent-memory-tools.js ~1285-1290), interleaved in render order: two facts around two notes.
    S.agentMemoryTools.executeRecall = async () => ({
      status: 'ok', notes: [{ id: NOTE_ID }, { id: NOTE_2 }], included_ids: [FACT_A, NOTE_ID, FACT_B, NOTE_2], shadow_ids: [],
      observation: { plan_outcome: 'planned', scanned: 7 }, });
    try { const result = await S.runner.replayTurn(S.PLAN_TURN, { brain, planComplete: S.planStub, verifyComplete: S.verifyStub });
      assert.deepEqual(result.injected_ids, [NOTE_ID, NOTE_2], 'only notes count as injected, in order');
      assert.deepEqual(result.fact_ids, [FACT_A, FACT_B], 'the situation facts are reported separately'); assert.equal(result.scanned, 7, "the observation's scanned count rides on the replay result"); // pinned here, never in tests/memory-selective-study.test.js, so the study's unit test never requires runner.js
    } finally { S.agentMemoryTools.executeRecall = original;
    }
  });
});
S.describe('advanceTo is chronological — a later verdict never leaks into an earlier turn', () => {
  let dir = null; let brain = null; const VERDICT = { note_id: NOTE_ID, relevance: 'irrelevant', judged_at_ms: BASE_MS + 1000, receipt_id: 'rcpt-syn-1', session_id: 'syn-s1', };
  S.before(async () => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-replay-adv-'));
    brain = await S.corpus.buildTempBrain(dir, { notes: [S.PLAN_NOTE], verdicts: [VERDICT], ts: BASE_MS + 500 });
  });
  S.after(() => S.closeBrain(brain));
  S.it('a verdict dated after the turn does not suppress the note', async () => {
    // ts = BASE+500 < verdict.judged_at_ms (BASE+1000): the verdict must NOT be in the brain yet.
    const result = await S.runner.replayTurn( { ...S.PLAN_TURN, ts_ms: BASE_MS + 500 }, { brain, planComplete: S.planStub, verifyComplete: S.verifyStub }, );
    assert.ok(result.injected_ids.includes(NOTE_ID), 'the note is not yet stood down');
  });
  S.it('the same verdict dated before a later turn DOES suppress the note', async () => {
    await S.corpus.advanceTo(brain, BASE_MS + 2000, { notes: [S.PLAN_NOTE], verdicts: [VERDICT] });
    const result = await S.runner.replayTurn(
      { ...S.PLAN_TURN, turn_key: 'syn-t4', ts_ms: BASE_MS + 2000 }, { brain, planComplete: S.planStub, verifyComplete: S.verifyStub }, );
    assert.equal(result.injected_ids.includes(NOTE_ID), false, 'the stood-down note is never injected');
  });
});
S.describe('the paired, clustered bootstrap and Holm correction', () => {
  // 20 clusters, one turn each, with a known −10 point difference between arm A (the new code) and B.
  const rowsA = []; const rowsB = [];
  for (let i = 0; i < 20; i += 1) { const value = 40 + i; // a spread of per-turn values, so resampling actually varies
    rowsA.push({ turn_key: `t${i}`, session_key: `s${i}`, value: value - 10 });
    rowsB.push({ turn_key: `t${i}`, session_key: `s${i}`, value });
  }
  const meanOf = (rows) => rows.reduce((sum, row) => sum + row.value, 0) / rows.length;
  S.it('is deterministic for a fixed seed', () => {
    const first = S.stats.clusterBootstrap(rowsA, rowsB, meanOf); const second = S.stats.clusterBootstrap(rowsA, rowsB, meanOf);
    assert.deepEqual(first, second);
  });
  S.it('a known −10 point drop gives a CI that excludes 0 and p_drop < 0.05', () => {
    const { delta, lo, hi, p_drop } = S.stats.clusterBootstrap(rowsA, rowsB, meanOf);
    assert.equal(delta, -10); assert.ok(lo < 0 && hi < 0, `CI must exclude 0, got [${lo}, ${hi}]`); assert.ok(p_drop < 0.05, `p_drop must be small, got ${p_drop}`);
  });
  S.it('identical arms give delta 0 and p_drop >= 0.5', () => { const { delta, p_drop } = S.stats.clusterBootstrap(rowsB, rowsB, meanOf);
    assert.equal(delta, 0); assert.ok(p_drop >= 0.5, `p_drop must be >= 0.5, got ${p_drop}`);
  });
  S.it('holm([0.01, 0.04, 0.03, 0.005]) equals the hand-computed adjusted values', () => {
    assert.deepEqual(S.stats.holm([0.01, 0.04, 0.03, 0.005]), [0.03, 0.06, 0.06, 0.02]);
  });
  S.it('verdict FAILS CLOSED: a missing or non-finite margin throws, naming the metric key', () => {
    const comparisons = [{ key: 'M1', delta: -12, p: 0.001 }];
    const namesM1 = (error) => error instanceof TypeError && /M1/.test(error.message);
    assert.throws(() => S.stats.verdict(comparisons, {}), namesM1, 'a missing entry must throw, not skip'); assert.throws(() => S.stats.verdict(comparisons, { M1: Number.NaN }), namesM1);
    assert.throws(() => S.stats.verdict(comparisons, { M1: Infinity }), namesM1); assert.throws(() => S.stats.verdict(comparisons, { M1: undefined }), namesM1);
    assert.throws(() => S.stats.verdict(comparisons, { M1: null }), namesM1);
    assert.throws(() => S.stats.verdict(comparisons, undefined), namesM1); assert.throws(() => S.stats.verdict(comparisons, null), namesM1);
    assert.throws(() => S.stats.verdict(comparisons, { M2: 10 }), namesM1, 'a margin for another metric is not this one');
    // A finite margin still decides, both ways, so the guard cannot mask a real drop.
    assert.equal(S.stats.verdict(comparisons, { M1: 10 }).verdict, 'FAIL'); assert.equal(S.stats.verdict(comparisons, { M1: 20 }).verdict, 'PASS');
    assert.equal(S.stats.verdict([{ key: 'M1', delta: 5, p: 0.9 }], { M1: 10 }).verdict, 'PASS');
  });
});
S.describe('scoreTurn + aggregate on hand-computed turns', () => { S.it('M1 excludes unjudged injected notes (condensed list) and lists them', () => {
    const rows = [ S.metrics.scoreTurn({ injected_ids: ['a', 'b'], elapsed_ms: 10 }, { turn_key: 't1', session_key: 's1' }, { needed: 'yes', labels: { a: 'relevant', b: 'irrelevant' } }),
      S.metrics.scoreTurn({ injected_ids: [], elapsed_ms: 20 }, { turn_key: 't2', session_key: 's1' }, { needed: 'no', labels: { c: 'irrelevant' } }),
      S.metrics.scoreTurn({ injected_ids: ['d', 'x'], elapsed_ms: 30 }, { turn_key: 't3', session_key: 's2' }, { needed: 'yes', labels: { d: 'partial', e: 'irrelevant' } }),
      S.metrics.scoreTurn({ injected_ids: ['f'], elapsed_ms: 40 }, { turn_key: 't4', session_key: 's2' }, { needed: 'no', labels: { f: 'relevant' } }), ];
    // Turn 3 injected an unjudged note `x`: excluded from M1's denominator, listed in `unjudged`.
    assert.deepEqual(rows[2].unjudged, ['x']); assert.deepEqual(rows[2].m1, { hit: 1, den: 1 });
    const agg = S.metrics.aggregate(rows);
    assert.equal(agg.M1, 75);   // (1 + 0 + 1 + 1) / (2 + 0 + 1 + 1) = 3/4
    assert.equal(agg.M2, 100);  // both needed turns covered
    assert.equal(agg.M3, 75);   // ½(TPR=1 + TNR=0.5)
    assert.equal(agg.M4, 100);  // both useful turns hit their single useful note
    assert.equal(agg.S1, 50);   // one of two needed=no turns injected
    assert.equal(agg.S3, 80);   // 4 judged of 5 injected
    assert.equal(agg.n_turns, 4);
  });
});
S.describe('no production constant is copied as a literal (RECALL_K excepted)', () => {
  // EVERY lane file, not only the runner: a copied production constant is a bug wherever it is
  // copied, so the eval library is listed by DIRECTORY — a new lane module is covered with no edit here.
  const LANE = fs.readdirSync(path.join(S.__dirname, '..', 'eval/memory-replay')).filter((f) => f.endsWith('.js'))
    .map((f) => `eval/memory-replay/${f}`).concat(['bin/memory-retrieval-eval.js', 'bin/memory-retrieval-freeze.js']);
  // The broker's deadline pair (7,152 − 300 = 6,852), its request budget (1,800) and the wrapper-netted
  // budget (1,608), in every spelling a file could copy: a lane file may IMPORT these, never write them.
  const COPIED = [/\b7152\b/, /7,152/, /\b6852\b/, /6,852/, /\b300\b/, /\b1800\b/, /1,800/, /\b1608\b/, /1,608/, /\b6000\b/, /\b5700\b/];
  /** Drop comments, so a constant is judged on the CODE that runs, not the prose documenting where
   *  the number comes from (the runner's header legitimately writes the derivation out). */
  const codeOnly = (src) => src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/[^\n]*/g, '$1');
  const srcOf = (rel) => fs.readFileSync(path.join(S.__dirname, '..', rel), 'utf8');
  const runnerSrc = srcOf('eval/memory-replay/runner.js'); const metricsSrc = srcOf('eval/memory-replay/metrics.js');
  const runnerCode = codeOnly(runnerSrc); const metricsCode = codeOnly(metricsSrc);
  S.it('imports the broker deadline pair, the request budget and the gate/query policy', () => {
    for (const re of [/agent-memory-broker/, /DEFAULT_DEADLINE_MS/, /DEADLINE_OFFSET_MS/, /RECALL_REQUEST_BUDGET/, /memory-turn-gate/, /controlOnlyMemoryPrompt/]) assert.match(runnerSrc, re);
  });
  S.it('never spells a broker deadline/budget literal in executable code — in ANY lane file', () => {
    for (const rel of LANE) { const code = codeOnly(srcOf(rel)); for (const form of COPIED) assert.equal(form.test(code), false, `${rel} must import the value, not write ${form}`); }
    // ...and the derivation is the imported pair, never a re-stated number.
    assert.match(runnerCode, /DEFAULT_DEADLINE_MS\s*-\s*DEADLINE_OFFSET_MS/);
    // The request budget is never DECLARED here — only imported (broker.js:157) and used.
    assert.equal(/(?:const|let|var)\s+RECALL_REQUEST_BUDGET\s*=/.test(runnerCode), false); assert.match(runnerCode, /budget:\s*RECALL_REQUEST_BUDGET/);
  });
  S.it('mirrors RECALL_LIMIT as RECALL_K=5 in exactly one place, and metrics re-uses it', () => {
    assert.equal(S.runner.RECALL_K, 5); assert.equal(S.runner.REPLAY_DEADLINE_MS, 6852);
    // The mirror lives once, in the runner; the metrics import it rather than re-declare a cap.
    assert.equal((runnerCode.match(/RECALL_K\s*=\s*5/g) || []).length, 1); assert.match(metricsCode, /require\('\.\/runner'\)/); assert.equal(/RECALL_LIMIT\s*=/.test(metricsCode), false);
    assert.equal((metricsCode.match(/RECALL_K/g) || []).length > 0, true);
  });
  S.it('sends the broker-derived request budget, whatever the broker sets it to', () => {
    // Not pinned to a number: the broker's budget belongs to another lane, and a legitimate change there
    // must move the replay with it, not turn this file red; the source check above proves it is imported.
    assert.equal(Number.isSafeInteger(S.runner.RECALL_REQUEST_BUDGET) && S.runner.RECALL_REQUEST_BUDGET > 0, true);
  });
});

// ── The hermetic property table. Every property drives `replayTurn` over a temp brain built from the SYNTHETIC corpus and comes PAIRED — a planted case that must be
// excluded and a positive control that must not (no property passes vacuously). No network, no model call, no port. The expiry / writing-rule exclusion hunk is NOT here:
// it re-lands with the production fix and ships those two tests with it.
// ─────────────────────────────────────────────────────────

 { const __split_t = require('../../../../../tools/wait-for'); S.hangGuardMsFor = __split_t.hangGuardMsFor; }

S.CORPUS_PATH = path.join(S.__dirname, '..', 'tests', 'fixtures', 'memory-retrieval-regression', 'corpus.json');
S.FLOORS_PATH = path.join(S.__dirname, '..', 'lint', 'memory-retrieval-floors-baseline.json');

// P6's per-test cap: the file's OWN tier hang guard (`tools/wait-for.js#hangGuardMsFor`), the value the existing tests-integration files use for a per-test `{ timeout: … }` (see
// `tests-integration/brain-join-embeddings.test.js:41`, `tests-integration/brain-sync-embeddings-fleet.test.js:32`). `test-timing-lint` TM-3 rejects any literal below `max(10000,
// hangGuardMsFor(file))` = 135000 here.
S.HANG_MS = S.hangGuardMsFor(S.__filename) || 150000;

S.SYNTHETIC = S.corpus.loadSynthetic(S.CORPUS_PATH);
S.synthTurn = (key) => S.SYNTHETIC.turns.find((turn) => turn.turn_key === key);
/** The gold-useful ids of a turn (`relevant` or `partial`), the "useful" definition. */
S.goldUseful = (turn) => Object.entries((turn.gold && turn.gold.labels) || {}).filter(([, label]) => label === 'relevant' || label === 'partial').map(([id]) => id);
S.describe('the hermetic memory-retrieval property table', () => { let dir = null; let brain = null;
  S.before(async () => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-replay-props-'));
    brain = await S.corpus.buildTempBrain(dir, { notes: S.SYNTHETIC.notes, verdicts: S.SYNTHETIC.verdicts });
  });
  S.after(() => S.closeBrain(brain));
  /** The corpus turn's stub seams: the exact planner/verifier JSON production parses. */
  const seamsFor = (turn) => { const seams = {};
    if (turn.planner_answer) seams.planComplete = async () => ({ content: JSON.stringify(turn.planner_answer) });
    if (turn.verifier_answer) seams.verifyComplete = async (args) => S.positionalAnswer(args.messages[0].content, S.SYNTHETIC.notes, turn.verifier_answer.notes); return seams; };
  const replay = (key, extra = {}) => S.runner.replayTurn(S.synthTurn(key), { brain, ...seamsFor(S.synthTurn(key)), ...extra });
  S.it('P1: every gold-useful note of a P1 turn is injected or held for the judge, within RECALL_K', async () => {
    const turn = S.synthTurn('syn-t-p1'); const result = await replay('syn-t-p1'); assert.equal(result.gated, 'recalled');
    // SELECTOR RULE (k = 1): the verifier injects only its best-ranked keep, so every gold-useful note must be SURFACED within the top RECALL_K — injected, or held in the shadow set the judge scores.
    const surfaced = [...result.injected_ids, ...result.shadow_ids]; const top = surfaced.slice(0, S.runner.RECALL_K);
    for (const id of S.goldUseful(turn)) assert.ok(top.includes(id), `${id} must be surfaced within k=${S.runner.RECALL_K}: injected=${JSON.stringify(result.injected_ids)} shadow=${JSON.stringify(result.shadow_ids)}`);
    const useful = new Set(S.goldUseful(turn)); assert.ok(result.injected_ids.length >= 1 && result.injected_ids.every((id) => useful.has(id)), `every injected note must be gold-useful: ${JSON.stringify(result.injected_ids)}`);
    // Planted at k too: a gold-IRRELEVANT note the same turn returns (the metric denominator as well as the numerator).
    assert.ok(surfaced.includes('syn-note-runner'), `the planted irrelevant note must ride the same surfaced window: ${JSON.stringify(surfaced)}`);
  });
  S.it('P2: machine turns are gated `skipped` and inject nothing; the same body as a human prompt injects', async () => {
    for (const key of ['syn-t-p2-notification', 'syn-t-p2-local', 'syn-t-p2-compaction']) { const result = await replay(key);
      assert.equal(result.gated, 'skipped', `${key} must be gated`); assert.equal(result.reason, 'machine_turn', `${key} reason`);
      assert.deepEqual(result.injected_ids, [], `${key} must inject nothing`); assert.deepEqual(result.shadow_ids, [], `${key} must shadow nothing`);
    }
    // Positive control: the notification's OWN body, as a human prompt, is not a machine turn and injects its planted note.
    const human = await replay('syn-t-p2-human');
    assert.equal(human.gated, 'recalled'); assert.ok(human.injected_ids.includes('syn-note-worker'), `the control turn must inject its note: ${JSON.stringify(human.injected_ids)}`);
  });
  S.it('P2b: a control-only prompt recalls exactly what its prior substantive prompt recalls', async () => {
    const control = await replay('syn-t-p2b-control'); const x = await replay('syn-t-p2b-x');
    assert.equal(control.gated, 'recalled');
    // The substitution is the observable: the control-only turn's query IS the prior substantive one, not its own glue prompt.
    assert.equal(control.query, S.synthTurn('syn-t-p2b-x').prompt); assert.notEqual(control.query, S.synthTurn('syn-t-p2b-control').prompt);
    assert.deepEqual(control.injected_ids, x.injected_ids, 'the control-only turn must inject exactly what X injects'); assert.ok(control.injected_ids.includes('syn-note-indent'));
  });
  S.it('P4: a note with an irrelevant verdict and no useful one is not injected; its unjudged twin is', async () => { const result = await replay('syn-t-p4');
    assert.equal(result.gated, 'recalled');
    // Planted: `syn-note-suppressed` carries one `irrelevant` verdict, dated before this turn, and no useful one — the automatic surface stands it down.
    assert.equal(result.injected_ids.includes('syn-note-suppressed'), false, `the stood-down note must never be injected: ${JSON.stringify(result.injected_ids)}`);
    // Positive control: the SAME content with no verdict (`syn-note-control`) is injected.
    assert.ok(result.injected_ids.includes('syn-note-control'), `the unjudged control note must be injected: ${JSON.stringify(result.injected_ids)}`);
  });
  S.it('P5: a declining planner abstains and a withholding verifier empties; the keep control injects', async () => {
    const declined = await replay('syn-t-p5-decline');
    assert.equal(declined.plan_outcome, 'declined'); assert.deepEqual(declined.injected_ids, [], 'a decline injects no note text');
    const withheld = await replay('syn-t-p5-none-kept');
    assert.deepEqual(withheld.injected_ids, [], 'a verifier that withholds every note injects nothing');
    assert.ok(withheld.shadow_ids.includes('syn-note-deploy'), `a withheld candidate must still be shadowed (visible to judging): ${JSON.stringify(withheld.shadow_ids)}`);
    // Positive control: planner need=true and the verifier keeps the note.
    const kept = await replay('syn-t-p5-keep');
    assert.ok(kept.injected_ids.includes('syn-note-deploy'), `the keep control must inject the note: ${JSON.stringify(kept.injected_ids)}`);
  });
  // P6's bound is asserted WITHOUT a wall-clock comparison (test-timing-lint TM-2 forbids a measured duration under a bound). Liveness is carried by the outcome instead: the hung seam never
  // settles, so `plan_outcome === 'fallback_timeout'` can only come from the planner's own deadline race firing.
  S.it('P6: a planner that never settles is bounded by deadlineMs and falls back', { timeout: S.HANG_MS }, async (t) => {
    const hangSeam = () => new Promise(() => { /* never settles, ignores abort: the deadline race is the ONLY bound */ });
    // `AbortSignal.timeout` (the planner's own bound) is UNREF'd on this Node, so a bare await would let the process exit before the timer fires: one ref'd interval holds the loop for the bounded
    // wait, and clears on `t.signal` abort, so a removed bound drains instead of hanging past the file.
    const keepAlive = setInterval(() => {}, 25);
    t.signal.addEventListener('abort', () => clearInterval(keepAlive), { once: true });
    const bounded = await S.runner.replayTurn(S.synthTurn('syn-t-p6-hang'),
      { brain, planComplete: hangSeam, verifyComplete: S.withholdAllStub, deadlineMs: 800 });
    clearInterval(keepAlive);
    assert.equal(bounded.plan_outcome, 'fallback_timeout', `a never-settling planner must fall back on its own deadline, never plan: ${JSON.stringify(bounded)}`); assert.deepEqual(bounded.injected_ids, []);
    // Positive control: a planner answering promptly plans (the bound must not fire early).
    const planned = await replay('syn-t-p6-planned');
    assert.equal(planned.plan_outcome, 'planned'); assert.ok(planned.injected_ids.includes('syn-note-deploy'));
  });
  S.it('floors: M1..M4 are at or above the ledger floors and the corpus hash matches', async () => {
    const ledger = JSON.parse(fs.readFileSync(S.FLOORS_PATH, 'utf8'));
    const sha = crypto.createHash('sha256').update(fs.readFileSync(S.CORPUS_PATH)).digest('hex');
    assert.equal(sha, ledger.corpus_sha256, 'the synthetic fixture bytes changed: the floors must be recomputed in an isolated commit');
    const rows = [];
    for (const turn of S.SYNTHETIC.turns) { const result = await replay(turn.turn_key);
      rows.push(S.metrics.scoreTurn(result, turn, { needed: turn.gold && turn.gold.needed, labels: (turn.gold && turn.gold.labels) || {} }));
    }
    const agg = S.metrics.aggregate(rows);
    for (const key of Object.keys(ledger.floors)) { assert.equal(typeof agg[key], 'number', `${key} must be measured over the corpus`); assert.ok(agg[key] >= ledger.floors[key], `${key}=${agg[key]} fell below the floor ${ledger.floors[key]}`); }
  });
});

// ── The freezer — `bin/memory-retrieval-freeze.js` + `eval/memory-replay/freeze.js`:
// over a SYNTHETIC CTM ledger (a temp sqlite file built here) and a SYNTHETIC
// temp brain (`tests/helpers/temp-brain-db.js#cloneDb`), every model seam injected. ─────────

S.freezeMod = require('../../../eval/memory-replay/freeze'); S.freezeBin = require('../../../bin/memory-retrieval-freeze');
// The other project's directory, from the tree's own layout table — never a literal (layout-literal-lint).
{ const __split_t = require('../../../../../tools/lib-repo-layout.js'); S.projectDirs = __split_t.projectDirs; S.REPO_ROOT = __split_t.REPO_ROOT; }

// The synthetic CTM ledger the fixtures build (the freezer and the eval read it read-only):
// the DDL and the insert, shared so a fixture cannot drift from the others.



/** The two set readers, the stdout capture and the judge seam every fixture assertion shares. */
S.readTurns = (dir) => fs.readFileSync(path.join(dir, 'turns.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
S.readManifest = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
S.capture = () => { let text = ''; return { write: (chunk) => { text += String(chunk); }, read: () => text }; };
/** Close a fixture brain; the run's disposable TMPDIR owns the directory. */
S.closeBrain = (brain) => { try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed */ } };