'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const LEDGER_DDL = `CREATE TABLE memory_injections (
  receipt_id TEXT PRIMARY KEY, session_id TEXT, prompt_id TEXT, client TEXT, arm TEXT, outcome TEXT,
  carrier_stage TEXT, job_kind TEXT, note_ids_json TEXT, ranks_json TEXT, scores_json TEXT,
  notice_chars INTEGER, elapsed_ms INTEGER, holdout_u TEXT, at_ms INTEGER, updated_at_ms INTEGER, plan_outcome TEXT, planner_ms INTEGER)`;
const LEDGER_INSERT = `INSERT INTO memory_injections
  (receipt_id, session_id, prompt_id, client, arm, outcome, carrier_stage, job_kind, note_ids_json,
   ranks_json, scores_json, notice_chars, elapsed_ms, holdout_u, at_ms, updated_at_ms, plan_outcome, planner_ms)
  VALUES (@receipt_id, @session_id, @prompt_id, @client, @arm, @outcome, NULL, 'recall', @note_ids_json,
   '[]', '[]', NULL, NULL, NULL, @at_ms, @at_ms, @plan_outcome, NULL)`;


S.describe('the replay eval CLI', () => {
  const FREEZE_MS = Date.parse('2026-11-26T00:00:00Z'); const SALT = S.freezeMod.SPLIT_SALT;
  const PER_SPLIT = S.evalMod.MIN_SPLIT_N; // exactly the floor: the smallest claims-able split
  // POOL_DEPTH (10) is the product depth, but this fixture's cost is POOL x 2 x MIN_SPLIT_N write-door inserts,
  // and at POOL_DEPTH the file itself measured 148 s / 193 s / 278 s against the integration tier's 300 s per-file
  // timeout (one attempt TIER TIMEOUT'd). 4 keeps the same shape — injected + shadow, digit-free, a real pool — and
  // the assertions about the product depth read freezeMod.POOL_DEPTH directly, so they are unaffected by this.
  const POOL = 4; // < POOL_DEPTH: contention margin for the 300 s integration file timeout
  const INJECTED_N = POOL / 2;
  const B_SMALL = 160; // a bootstrap width a TEST can afford; production stays BOOTSTRAP_B
  const LEDGER_WINDOW_DAYS = 3650; // the reader's window is wall-clock; ten years cannot age this out
  const SMALL_PER_SPLIT = 40; // < MIN_SPLIT_N, and BOTH splits short: an unarguable INCONCLUSIVE
  // Privacy: these live ONLY in the fixture's prompt / note text, so a stdout leak is greppable.
  const PROMPT_MARKER = 'ZZEVALPROMPTZZ'; const NOTE_MARKER = 'ZZEVALNOTEZZ';
  const ACCEPT_REASON = 'test: a deliberate, recorded degradation';
  const letter = (n) => String.fromCharCode(97 + n);
  /** `i` → three lowercase letters: a stable, digit-free per-turn token. */
  const tokenFor = (i) => letter(Math.floor(i / 26) % 26) + letter(i % 26) + letter(Math.floor(i / 676) % 26);
  const indexOfToken = (t) => (t.charCodeAt(0) - 97) * 26 + (t.charCodeAt(1) - 97) + (t.charCodeAt(2) - 97) * 676;
  const noteIdFor = (i, slot) => `syn-eval-note-${tokenFor(i)}-${letter(slot)}`;
  const noteTextFor = (i, slot) => `${NOTE_MARKER} alpha bravo zulu${tokenFor(i)} delta slot${letter(slot)}`;
  // The prompt names its turn in DIGITS; the notes it should recall name theirs in LETTERS — the two alphabets are what make the planner load-bearing: only its query bridges them.
  const promptFor = (i) => `${PROMPT_MARKER} remind me about the earlier convention we agreed on, item ${i}`;
  /** The turn index a planner / judge card is about, or -1 when the card names no turn. */
  const indexIn = (card) => { const found = /item (\d+)/.exec(card); return found ? Number(found[1]) : -1; };
  /** The session ids that land in one split, walked deterministically through the session space. */
  const sessionsFor = (split) => {
    const out = []; for (let k = 0; out.length < PER_SPLIT; k += 1) { const id = `syn-eval-sess-${k}`; if (S.freezeMod.splitFor(SALT, id) === split) out.push(id); }
    return out; };
  const SESSIONS = [...sessionsFor('tune'), ...sessionsFor('holdout')]; const turnOf = (index) => ({
    receipt_id: `syn-eval-rcpt-${tokenFor(index)}`, session_id: SESSIONS[index], prompt_id: `syn-eval-prompt-${tokenFor(index)}`,
    client: 'claude', plan_outcome: 'planned',
    at_ms: FREEZE_MS - (SESSIONS.length - index) * 60000, injected: Array.from({ length: INJECTED_N }, (_, s) => noteIdFor(index, s)), shadow: Array.from({ length: INJECTED_N }, (_, s) => noteIdFor(index, s + INJECTED_N)), });
  const TURNS = SESSIONS.map((_, index) => turnOf(index));
  // One knowledge row per pooled note, in the write door's own canonical shape (corpus.js#_insertNote).
  const NOTE_ROWS = TURNS.flatMap((_, index) => Array.from({ length: POOL }, (_, slot) => ({
    id: noteIdFor(index, slot), key: `syn-eval-key-${tokenFor(index)}-${letter(slot)}`, type: 'fact', scope_kind: 'repository', repository_id: 'syn-eval-repo', created_at_ms: FREEZE_MS - 86400000, summary: noteTextFor(index, slot), body: noteTextFor(index, slot), })));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-eval-'));
  const ledgerPath = path.join(root, 'ctm-ledger', 'task-manager.db'); const brainDir = path.join(root, 'brain');
  const setDir = path.join(root, 'set'); const smallDir = path.join(root, 'small'); let brain = null;
  /** A read-only synthetic CTM ledger: one delivered row per turn, plus its shadow sibling. */
  const writeLedger = (file, turns) => { fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new (require('better-sqlite3'))(file);
    try { db.exec(LEDGER_DDL);
      const insert = db.prepare(LEDGER_INSERT);
      for (const turn of turns) {
        insert.run({ receipt_id: turn.receipt_id, session_id: turn.session_id, prompt_id: turn.prompt_id, client: turn.client, arm: 'inject', outcome: 'delivered', note_ids_json: JSON.stringify(turn.injected), at_ms: turn.at_ms, plan_outcome: turn.plan_outcome });
        insert.run({ receipt_id: `${turn.receipt_id}#shadow`, session_id: turn.session_id, prompt_id: turn.prompt_id, client: turn.client, arm: 'shadow', outcome: 'selected', note_ids_json: JSON.stringify(turn.shadow), at_ms: turn.at_ms, plan_outcome: null });
      }
    } finally { db.close(); }
  };
  // The small set gets its OWN ledger (40 + 40 turns) rather than a `--target-turns` slice: a slice of the big ledger's `at_ms` order would be single-split, and the point is a split that is short.
  const SMALL_TURNS = [...TURNS.slice(0, SMALL_PER_SPLIT), ...TURNS.slice(PER_SPLIT, PER_SPLIT + SMALL_PER_SPLIT)];
  const smallLedgerPath = path.join(root, 'small-ledger', 'task-manager.db');
  /** The turn reader the freezer calls: the receipt carries the token, so the prompt is recoverable. */
  const readTurn = async ({ receiptId }) => {
    const found = /^syn-eval-rcpt-([a-z]{3})$/.exec(String(receiptId || '')); if (!found) return { error: 'turn_not_found' };
    const index = indexOfToken(found[1]); if (!(index >= 0 && index < SESSIONS.length)) return { error: 'turn_not_found' };
    return { prompt_text: promptFor(index), reply_text: '', next_prompt_text: '' };
  };
  /** The planner's card carries the turn's prompt; the query it returns is the turn's own token. */
  const planStub = async (args) => { const card = args.messages.map((m) => m.content).join('\n'); const index = indexIn(card);
    // `zzz` is out of the token range, so a card the stub cannot read recalls NOTHING rather than silently landing on a real turn's notes.
    return { content: JSON.stringify({ need_memory: true, queries: [`zulu${index >= 0 ? tokenFor(index) : 'zzz'}`] }) }; };
  /** Keeps a/b/c, withholds d/e — the healthy arm the baseline is written from. Labels per RECORD, not per `[i] ` line: an owner-assertion record renders via `_canonicalBlock`, so its text is on the record's continuation lines. */
  const verifyStub = async (args) => ({ content: JSON.stringify({ labels: String(args.messages[0].content).split('\nNOTES:\n').pop().split(/\n(?=\[\d+\] )/).map((block) => (/zulu[a-z]{3} delta slot[abc]/.test(block) ? 'relevant' : 'irrelevant')) }) });
  const relevanceOf = (id) => (/-[ab]$/.test(id) ? 'relevant' : /-c$/.test(id) ? 'partial' : 'irrelevant');
  const judgeStub = async (args) => {
    const card = args.messages.map((m) => m.content).join('\n'); const ids = [...card.matchAll(/^- id=(\S+)/gm)].map((m) => m[1]); const index = Math.max(0, indexIn(card));
    return { content: JSON.stringify({ needed: index % 5 === 4 ? 'no' : 'yes', notes: ids.map((id) => ({ id, relevance: relevanceOf(id), usage: 'used' })) }) };
  };
  const capture = () => { let text = ''; return { write: (chunk) => { text += String(chunk); }, read: () => text }; };
  let clock = 0; const runEval = async (argv, extra = {}) => {
    clock += 1; const nowMs = FREEZE_MS + clock * 1000; const output = capture(); const err = capture();
    const code = await S.evalBin.main(argv, { brain, output, err, B: B_SMALL, now: () => nowMs, gitRev: () => 'test-rev', planComplete: planStub, verifyComplete: verifyStub, ...extra });
    return { code, out: output.read(), err: err.read(), nowMs };
  };
  const runRecordPath = (dir, nowMs) => path.join(dir, S.evalMod.RUNS_DIR, `${new Date(nowMs).toISOString().replace(/[:.]/g, '-')}.json`);
  const reasonsOf = (out) => { const line = out.split('\n').find((l) => l.startsWith('  inconclusive_reasons=')); return line ? JSON.parse(line.slice('  inconclusive_reasons='.length)) : []; };
  const failingOf = (out) => { const line = out.split('\n').find((l) => l.startsWith('  failing=')); return line ? line.slice('  failing='.length).split(',') : []; };
  /** One `Mx=nn.nn 95% CI [lo, hi]` line per reported metric — the expected shape, literally. */
  const CI_LINE = /^ {2}[MS]\d=\d+\.\d{2} 95% CI \[\d+\.\d{2}, \d+\.\d{2}\]$/;
  // ── The production seams ────────────────────────────────────────────────────────────────────────
  // `--routing-brain` names a read-only snapshot the production seams resolve model roles and provider
  // keys on. The set's TEMP brain holds neither, so without it the judge is never wired and every
  // unpooled injected note stays unjudged (`judged_gap`). These helpers prove that wiring end to end.
  const routingDir = path.join(root, 'routing'); const routingBrainPath = path.join(routingDir, 'brain.db');
  /** Seed the routing brain with the ONE row `resolveJudgeModel` needs: a resolvable judge default. */
  const seedRoutingBrain = async () => { fs.mkdirSync(routingDir, { recursive: true });
    const rb = await S.corpus.buildTempBrain(routingDir, {});
    rb.upsertModelProvider({ id: 'anthropic-rb', name: 'Anthropic', type: 'anthropic', apiKeyEncrypted: 'unit-key' });
    rb.upsertModelRegistryEntry({ id: 'anthropic-rb:judge-x', providerId: 'anthropic-rb', modelId: 'judge-x', displayName: 'Judge' });
    rb.setModelDefault('judge', 'anthropic-rb:judge-x'); rb.closeDb(true);
  };
  /** A planner that recalls the NEXT turn's notes — UNPOOLED for this turn, so the judge is reached. */
  const offTurnPlan = async (args) => { const index = indexIn(args.messages.map((m) => m.content).join('\n'));
    return { content: JSON.stringify({ need_memory: true, queries: [`zulu${tokenFor((index + 1) % SESSIONS.length)}`] }) };
  };
  /** A verifier that keeps EVERY recalled note — including the unpooled ones the judge must label. */
  const keepAllVerify = async (args) => ({ content: JSON.stringify({ labels: S.shownLines(args.messages[0].content).map(() => 'relevant') }) });
  /** A judge-only seam: label EVERY shown note `relevance`, so the verdict is the label's alone. */
  const judgeSeam = (relevance) => async (args) => {
    const ids = [...args.messages.map((m) => m.content).join('\n').matchAll(/^- id=(\S+)/gm)].map((m) => m[1]);
    return { content: JSON.stringify({ needed: 'yes', notes: ids.map((id) => ({ id, relevance, usage: 'used' })) }) };
  };
  S.before(async () => { fs.mkdirSync(brainDir, { recursive: true });
    writeLedger(ledgerPath, TURNS);
    writeLedger(smallLedgerPath, SMALL_TURNS);
    await seedRoutingBrain(); // the routing brain is built FIRST: it briefly owns the brain singleton
    brain = await S.corpus.buildTempBrain(brainDir, { notes: NOTE_ROWS, verdicts: [] });
  });
  S.after(() => { if (brain) brain.closeDb();
  });
  const freezeDeps = (extra = {}) => ({
    brain, Database: require('better-sqlite3'), readTurn, codeSha: 'test-sha', judgeModel: 'model-judge', crossModel: 'model-cross',
    now: () => FREEZE_MS, planComplete: planStub, verifyComplete: verifyStub, judgeComplete: judgeStub, crossComplete: judgeStub, ...extra, });
  S.it('reports M1–M5 and S1–S4 with 95% CIs, n turns/sessions, and calls per role', async () => {
    const frozen = await S.freezeBin.main(['--out', setDir, '--ledger', ledgerPath, '--since-days', String(LEDGER_WINDOW_DAYS), '--target-turns', String(SESSIONS.length), '--declined-share', '0'], { ...freezeDeps(), output: capture(), err: capture() });
    assert.equal(frozen, S.freezeMod.EXIT.ok, 'the fixture set freezes clean');
    const manifest = JSON.parse(fs.readFileSync(path.join(setDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.counts.by_split.tune, PER_SPLIT); assert.equal(manifest.counts.by_split.holdout, PER_SPLIT);
    const run = await runEval(['--set', setDir, '--write-baseline', 'main']);
    assert.equal(run.code, S.evalMod.EXIT.pass, run.err); assert.match(run.out, /^memory-retrieval-eval set=set split=holdout mode=cassette /m);
    for (const metric of S.evalMod.REPORTED_METRICS) {
      assert.match(run.out, new RegExp(`^  ${metric}=`, 'm'), `${metric} is reported`);
    }
    // M1–M5 and S1–S3 each carry a 95% CI; S4 is a pair of count maps and carries none.
    assert.deepEqual(S.evalMod.REPORTED_METRICS, ['M1', 'M2', 'M3', 'M4', 'M5', 'S1', 'S2', 'S3']);
    const metricLines = run.out.split('\n').filter((l) => CI_LINE.test(l));
    assert.equal(metricLines.length, S.evalMod.REPORTED_METRICS.length, 'every reported metric carries a CI');
    assert.match(run.out, new RegExp(`  n_turns=${PER_SPLIT} n_sessions=${PER_SPLIT} `));
    assert.match(run.out, /  S4=plan_outcome=\{"planned":\d+\} gate=/); assert.match(run.out, /  llm_calls planner: calls=\d+ tokens=/);
    assert.match(run.out, /  llm_calls verifier: calls=\d+ tokens=/);
    // Metrics, counts, ids and hashes only — never a prompt or a note.
    assert.equal(run.out.includes(PROMPT_MARKER), false, 'no prompt text on stdout');
    assert.equal(run.out.includes(NOTE_MARKER), false, 'no note text on stdout');
    assert.equal(fs.existsSync(path.join(S.evalMod.baselineFile(setDir, 'main'))), true);
  });
  S.it('the same code against its own baseline exits 0 PASS with every gated Δ at 0', async () => {
    const run = await runEval(['--set', setDir, '--baseline', 'main']);
    assert.equal(run.code, S.evalMod.EXIT.pass, run.err); assert.match(run.out, /^verdict=PASS$/m);
    assert.match(run.out, new RegExp(`  baseline=main paired_turns=${PER_SPLIT} unpaired_turns=0`));
    for (const metric of S.evalMod.GATED_METRICS) {
      assert.match(run.out, new RegExp(`^  Δ${metric}=0\\.00 95% CI \\[0\\.00, 0\\.00\\] p_adj=1\\.0000$`, 'm'));
    }
    assert.equal(failingOf(run.out).length, 0);
    assert.match(run.out, /  cassette misses=0/, 'the first run cached every recorded model answer');
  });
  S.it('a degraded config exits 1 FAIL naming the metric, and --env is run-scoped and not cached', async () => {
    // (a) a stub verifier that withholds everything, with the set's cassette bypassed so the stub is the arm actually under test (a miss would otherwise be served the recorded healthy answer).
    const withheld = await runEval(['--set', setDir, '--baseline', 'main'], {
      cassette: { rows: [], byKey: new Map() }, recordCassette: false, verifyComplete: S.withholdAllStub, });
    assert.equal(withheld.code, S.evalMod.EXIT.fail, withheld.err); assert.match(withheld.out, /^verdict=FAIL$/m);
    assert.ok(failingOf(withheld.out).includes('M2'), `M2 named: ${withheld.out}`);
    // (b) the --env flag path: the flag is read at CALL time, so it reaches a module that was already loaded at process start.
    const prior = process.env.MEMDA_MEMORY_VERIFIER;
    const envRun = await runEval(['--set', setDir, '--baseline', 'main', '--env', 'MEMDA_MEMORY_VERIFIER=0']);
    assert.equal(envRun.code, S.evalMod.EXIT.fail, envRun.err); assert.match(envRun.out, /^verdict=FAIL$/m);
    assert.deepEqual(failingOf(envRun.out), ['M1'], `the degraded run names M1: ${envRun.out}`);
    assert.equal(process.env.MEMDA_MEMORY_VERIFIER, prior, 'the parent env is restored afterwards');
    // …and the very next run in the SAME process is healthy again: nothing was cached at import time.
    const healthy = await runEval(['--set', setDir, '--baseline', 'main']);
    assert.equal(healthy.code, S.evalMod.EXIT.pass, 'no module-load caching of the env flag'); assert.match(healthy.out, /^verdict=PASS$/m);
  });
  S.it('--env MEMDA_MEMORY_PLANNER=0 exits 1 FAIL naming the coverage metric', async () => { const prior = process.env.MEMDA_MEMORY_PLANNER;
    process.env.MEMDA_MEMORY_PLANNER = '1';
    try { const run = await runEval(['--set', setDir, '--baseline', 'main', '--env', 'MEMDA_MEMORY_PLANNER=0']);
      assert.equal(run.code, S.evalMod.EXIT.fail, run.err); assert.match(run.out, /^verdict=FAIL$/m);
      assert.ok(failingOf(run.out).includes('M2'), `M2 named: ${run.out}`);
      assert.match(run.out, /  S4=plan_outcome=\{"planner_off":\d+\}/);
      assert.equal(process.env.MEMDA_MEMORY_PLANNER, '1', 'restored to its exact prior value, not deleted');
    } finally { if (prior === undefined) delete process.env.MEMDA_MEMORY_PLANNER;
      else process.env.MEMDA_MEMORY_PLANNER = prior;
    }
  });
  S.it('--write-baseline refuses after a FAIL, and --accept-regression records the reason', async () => {
    const priorBaselines = fs.readdirSync(path.join(setDir, S.evalMod.BASELINES_DIR)).sort();
    const refused = await runEval(['--set', setDir, '--baseline', 'main', '--write-baseline', 'other', '--env', 'MEMDA_MEMORY_VERIFIER=0']);
    assert.equal(refused.code, S.evalMod.EXIT.fail); assert.match(refused.out, /^verdict=FAIL$/m);
    assert.match(refused.err, /refusing to write baseline other after a FAIL/);
    assert.equal(fs.existsSync(S.evalMod.baselineFile(setDir, 'other')), false, 'the baseline was never silently replaced');
    assert.deepEqual(fs.readdirSync(path.join(setDir, S.evalMod.BASELINES_DIR)).sort(), priorBaselines);
    const accepted = await runEval(['--set', setDir, '--baseline', 'main', '--write-baseline', 'other', '--env', 'MEMDA_MEMORY_VERIFIER=0', '--accept-regression', ACCEPT_REASON]);
    assert.equal(accepted.code, S.evalMod.EXIT.pass, accepted.err); assert.match(accepted.out, /^verdict=FAIL\(accepted\)$/m);
    const written = JSON.parse(fs.readFileSync(S.evalMod.baselineFile(setDir, 'other'), 'utf8'));
    assert.equal(written.accepted_regression, ACCEPT_REASON);
  });
  S.it('a set whose id or hash differs from the baseline exits 2 INCONCLUSIVE', async () => { const staleDir = path.join(root, 'stale');
    fs.cpSync(setDir, staleDir, { recursive: true });
    const manifest = JSON.parse(fs.readFileSync(path.join(staleDir, 'manifest.json'), 'utf8'));
    manifest.set_id = 'renamed-in-test';
    fs.writeFileSync(path.join(staleDir, 'manifest.json'), JSON.stringify(manifest));
    const run = await runEval(['--set', staleDir, '--baseline', 'main']);
    assert.equal(run.code, S.evalMod.EXIT.inconclusive, run.err); assert.match(run.out, /^verdict=INCONCLUSIVE$/m);
    const reasons = reasonsOf(run.out);
    assert.ok(reasons.some((r) => r.startsWith('set_id_mismatch:')), `set_id_mismatch: ${run.out}`);
    assert.ok(reasons.includes('set_hash_mismatch'), `set_hash_mismatch: ${run.out}`);
  });
  S.it('a split below MIN_SPLIT_N exits 2 INCONCLUSIVE naming the short split', async () => {
    const frozen = await S.freezeBin.main(['--out', smallDir, '--ledger', smallLedgerPath, '--since-days', String(LEDGER_WINDOW_DAYS), '--target-turns', String(2 * SMALL_PER_SPLIT), '--declined-share', '0'], { ...freezeDeps(), output: capture(), err: capture() });
    // The freezer itself flags the shortfall (exit 2) but still writes the set — that set is the fixture.
    assert.equal(frozen, S.freezeMod.EXIT.tooFewTurns);
    const manifest = JSON.parse(fs.readFileSync(path.join(smallDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.counts.by_split.tune, SMALL_PER_SPLIT); assert.equal(manifest.counts.by_split.holdout, SMALL_PER_SPLIT);
    const run = await runEval(['--set', smallDir]);
    assert.equal(run.code, S.evalMod.EXIT.inconclusive, run.err); assert.match(run.out, /^verdict=INCONCLUSIVE$/m);
    assert.match(run.out, new RegExp(`  n_turns=${SMALL_PER_SPLIT} `));
    assert.ok(reasonsOf(run.out).includes(`split_below_min_n:holdout=${SMALL_PER_SPLIT}<${S.evalMod.MIN_SPLIT_N}`), run.out);
  });
  S.it('a cassette miss under --cassette-only exits 2 INCONCLUSIVE and never goes live', async () => {
    const run = await runEval(['--set', setDir, '--baseline', 'main', '--cassette-only'],
      { cassette: { rows: [], byKey: new Map() }, recordCassette: false });
    assert.equal(run.code, S.evalMod.EXIT.inconclusive, run.err); assert.match(run.out, /^verdict=INCONCLUSIVE$/m);
    assert.match(run.out, new RegExp(`  cassette misses=${PER_SPLIT}`));
    assert.ok(reasonsOf(run.out).includes(`cassette_miss:${PER_SPLIT}`), run.out);
    // The missed seam failed CLOSED (the planner's own error mode), so nothing was silently injected.
    assert.match(run.out, /  S4=plan_outcome=\{"fallback_error":\d+\}/);
  });
  S.it('--aa runs A/A on the tune split, prints a q95 |Δ| per metric and writes min_effect.json', async () => {
    const run = await runEval(['--set', setDir, '--aa']);
    assert.equal(run.code, S.evalMod.EXIT.pass, run.err); assert.match(run.out, /^verdict=AA$/m);
    assert.match(run.out, /^memory-retrieval-eval set=set split=tune mode=cassette /m);
    for (const metric of S.evalMod.GATED_METRICS) {
      assert.match(run.out, new RegExp(`^  aa_abs_delta_q95 ${metric}=\\d+\\.\\d{2} margin=\\d+\\.\\d{2}$`, 'm'));
    }
    const doc = JSON.parse(fs.readFileSync(path.join(setDir, S.evalMod.MIN_EFFECT_FILE), 'utf8'));
    assert.equal(doc.set_id, 'set'); assert.equal(doc.split, 'tune');
    assert.equal(doc.source, 'aa'); assert.equal(typeof doc.measured.M1, 'number');
    for (const metric of S.evalMod.GATED_METRICS) { assert.equal(doc.margins[metric], Math.max(S.evalMod.MIN_EFFECT_FLOOR_PP, doc.measured[metric]));
    }
  });
  S.it('the run record is private (0600) and carries no prompt or note text', async () => {
    const run = await runEval(['--set', setDir, '--baseline', 'main']); const file = runRecordPath(setDir, run.nowMs);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the run record is 0600');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(record.kind, 'eval'); assert.equal(record.verdict, 'PASS');
    assert.equal(record.per_turn.length, PER_SPLIT);
    assert.deepEqual(Object.keys(record.per_turn[0]).sort(), ['decision', 'elapsed_ms', 'injected_count', 'injected_ids', 'm1', 'm2', 'm3', 'm4', 's1', 's2', 'session_key', 'split', 'turn_key', 'unjudged']);
    const raw = fs.readFileSync(file, 'utf8');
    assert.equal(raw.includes(PROMPT_MARKER), false, 'no prompt text in the record'); assert.equal(raw.includes(NOTE_MARKER), false, 'no note text in the record');
    assert.match(fs.readFileSync(path.join(setDir, S.evalMod.MANIFEST_FILE), 'utf8'), /"set_id": "set"/);
  });
  S.it('--routing-brain routes every live seam to the routing brain and judges the unpooled notes', async () => {
    const calls = []; const dbPaths = [];
    const completeForRole = async (args) => { calls.push(args); dbPaths.push(args.brain.getDbPath());
      if (args.task === 'memory-planner') return offTurnPlan(args);
      if (args.task === 'memory-verifier') return keepAllVerify(args);
      return judgeSeam('relevant')(args); };
    // `planComplete`/`verifyComplete` are deliberately UNSET: in live mode production fills both from
    // the routing seam — the thing under test — so EVERY seam call must carry the routing brain.
    const run = await runEval(['--set', setDir, '--mode', 'live', '--routing-brain', routingBrainPath],
      { planComplete: undefined, verifyComplete: undefined, completeForRole });
    assert.equal(run.code, S.evalMod.EXIT.pass, run.err);
    assert.equal(new Set(calls.map((c) => c.brain)).size, 1, 'every live call resolves on ONE brain');
    assert.notEqual(calls[0].brain, brain, 'never the set temp brain');
    // AT CALL TIME: main's `finally` closes the routing brain, so a post-run getDbPath() reads the default.
    assert.equal(dbPaths[0], routingBrainPath, 'the --routing-brain file itself');
    assert.ok(calls.some((c) => c.task === 'memory-judge'), 'the judge was reached for the unpooled notes');
    assert.equal(reasonsOf(run.out).some((r) => r.startsWith('judged_gap:')), false, 'no judged gap');
    assert.match(run.out, /^memory-retrieval-eval set=set split=holdout mode=live .*routing_brain=true$/m);
    assert.equal(JSON.parse(fs.readFileSync(runRecordPath(setDir, run.nowMs), 'utf8')).routing_brain, true);
  });
  S.it('a degraded config that injects only irrelevant new notes exits 1 FAIL, never 2', async () => {
    // The planner recalls the next turn's notes (unpooled here); the judge labels them all `irrelevant`,
    // so M1 collapses against the healthy baseline. With the judge WIRED this is a real FAIL (exit 1);
    // without it (at HEAD) those notes stay unjudged and the run is INCONCLUSIVE (exit 2, `judged_gap`).
    const run = await runEval(['--set', setDir, '--baseline', 'main', '--routing-brain', routingBrainPath], {
      planComplete: offTurnPlan, verifyComplete: keepAllVerify, completeForRole: judgeSeam('irrelevant'),
      cassette: { rows: [], byKey: new Map() }, recordCassette: false });
    assert.equal(run.code, S.evalMod.EXIT.fail, run.out + run.err);
    assert.match(run.out, /^verdict=FAIL$/m); assert.ok(failingOf(run.out).includes('M1'), `M1 named: ${run.out}`);
    assert.equal(reasonsOf(run.out).some((r) => r.startsWith('judged_gap:')), false, 'judge-new labelled every note');
  });
  S.it('without --routing-brain the judge seam is never called and the notice is printed', async () => { const calls = [];
    const run = await runEval(['--set', setDir], { completeForRole: async (args) => { calls.push(args); return { content: '{}' }; } });
    assert.equal(run.code, S.evalMod.EXIT.pass, run.err);
    assert.equal(calls.length, 0, 'no live seam call: the set serves the recorded planner/verifier answers'); assert.match(run.err, /--routing-brain not given: judge-new is off/);
    assert.match(run.out, /routing_brain=false/);
  });
  S.it('--routing-brain with no judge model exits 3 naming the cause', async () => {
    const run = await runEval(['--set', setDir, '--routing-brain', path.join(brainDir, 'brain.db')]);
    assert.equal(run.code, S.evalMod.EXIT.error, run.out + run.err);
    assert.match(run.err, /has no judge model/);
  });
});