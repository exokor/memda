'use strict';
const S = require('../state');
const psearchStub = require('../parts/01-search-stub');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const BASE_MS = 1_700_000_000_000;
const LEDGER_DDL = `CREATE TABLE memory_injections (
  receipt_id TEXT PRIMARY KEY, session_id TEXT, prompt_id TEXT, client TEXT, arm TEXT, outcome TEXT,
  carrier_stage TEXT, job_kind TEXT, note_ids_json TEXT, ranks_json TEXT, scores_json TEXT,
  notice_chars INTEGER, elapsed_ms INTEGER, holdout_u TEXT, at_ms INTEGER, updated_at_ms INTEGER, plan_outcome TEXT, planner_ms INTEGER)`;
const LEDGER_INSERT = `INSERT INTO memory_injections
  (receipt_id, session_id, prompt_id, client, arm, outcome, carrier_stage, job_kind, note_ids_json,
   ranks_json, scores_json, notice_chars, elapsed_ms, holdout_u, at_ms, updated_at_ms, plan_outcome, planner_ms)
  VALUES (@receipt_id, @session_id, @prompt_id, @client, @arm, @outcome, NULL, 'recall', @note_ids_json,
   '[]', '[]', NULL, NULL, NULL, @at_ms, @at_ms, @plan_outcome, NULL)`;


S.describe('the frozen private labelled set', () => { const FREEZE_MS = Date.parse('2026-11-26T00:00:00Z');
  // The two markers the test greps stdout for: they appear in the FIXTURE's prompt and note text only.
  const PROMPT_MARKER = 'ZZPROMPTMARKERZZ'; const NOTE_MARKER = 'ZZNOTEMARKERZZ'; const DELIVERED_N = 320; const DECLINED_N = 40;
  // The ledger window the CLI is asked for. The reader's window starts at WALL-CLOCK `now - days`, so a
  // narrow window would age this fixed-timestamp fixture out of range; ten years cannot.
  const LEDGER_WINDOW_DAYS = 3650;
  const POOL_SIZE = S.freezeMod.POOL_DEPTH; // 5 injected + 5 shadow
  // A pooled note judged under an OLDER rubric: its turn is NO LONGER dropped — labels are re-judged at freeze time. It belongs to a receipt of its own, carries a FULL ledger
  // pool (5 injected — the first with the stored old-rubric verdict — plus 5 shadow ids), so depth 10 holds.
  const STALE_NOTE = 'syn-freeze-note-stale';
  const STALE_POOL = [STALE_NOTE, ...Array.from({ length: 4 }, (_, slot) => `syn-freeze-stale-${slot}`)];
  const STALE_SHADOW = Array.from({ length: 5 }, (_, slot) => `syn-freeze-stale-shadow-${slot}`);
  // A SHADOW-ONLY turn — the verifier withheld every candidate, so no `inject` row exists; only its `sh-` shadow row carries these withheld ids.
  const WITHHELD_IDS = Array.from({ length: 5 }, (_, slot) => `syn-freeze-withheld-${slot}`);
  const SHADOW_ONLY_RECEIPT = 'sh-0123456789abcdef01234567';
  // A SECOND temp ledger whose window is LARGER than `deps.ledgerLimit` — 6 delivered rows (`win-d0`..`win-d5`, note ids already in the fixture brain) and 2 shadow-only `sh-` rows, the
  // `sh-` rows the NEWEST: the old `slice(0, cap)` kept the two OLDEST delivered rows and dropped both `sh-` rows.
  const WIN_LIMIT = 4;
  const WIN_ROWS = [
    ...Array.from({ length: 6 }, (_, i) => ({ receipt_id: `win-d${i}`, session_id: `win-s${i}`, prompt_id: `win-p${i}`, client: 'claude', arm: 'inject', outcome: 'delivered', notes: [`syn-freeze-note-${i}`], at_ms: FREEZE_MS - (6 - i) * 1000, plan_outcome: 'planned' })),
    ...Array.from({ length: 2 }, (_, j) => ({ receipt_id: `sh-00000000000000000000000${j}`, session_id: `win-w${j}`, prompt_id: `win-wp${j}`, client: 'claude', arm: 'shadow', outcome: 'selected', notes: WITHHELD_IDS, at_ms: FREEZE_MS - 500 + j * 100, plan_outcome: null })), ];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-freeze-'));
  const ledgerPath = path.join(root, 'ctm-ledger', 'task-manager.db'); const brainDir = path.join(root, 'brain');
  const WIN_LEDGER = path.join(root, 'win-ledger', 'task-manager.db');
  /** The invented note ids: pool ids are shared across turns in blocks of `POOL_SIZE`, so the fixture brain carries 4 blocks of 10 notes rather than one row per turn. */
  const noteIdFor = (turnIndex, slot) => `syn-freeze-note-${(turnIndex % 4) * POOL_SIZE + slot}`;
  const noteTextFor = (id) => `${NOTE_MARKER} remembered fact ${id}`;
  // ── The rows the freezer's LOCAL turn reader serves ───────────────────────────────────────────────
  // Dated TWENTY years back, outside the ten-year window every other test asks for, so no count they assert moves: the claude row via the JSONL written in `before()`, the codex row via CTM's
  // checked-in synthetic rollout, and the last two are the refusals (no `transcript_files` entry, no reader). ───
  const LOCAL_WINDOW_DAYS = LEDGER_WINDOW_DAYS + 3650; const LOCAL_JSONL = path.join(root, 'local-claude.jsonl');
  const LOCAL_AGE_MS = 332640000000; // ~10.5 years: older than every 3,650-day window, inside ours
  const CODEX_ROLLOUT = path.join(S.REPO_ROOT, S.projectDirs().ctm, 'tests', 'fixtures', 'codex-memory-turn', 'rollout-basic.jsonl');
  const LOCAL_PROMPT = 'local claude prompt'; const LOCAL_ROWS = [
    { receipt_id: 'rcpt-local-claude', session_id: 'loc-sess-claude', prompt_id: 'loc-prompt-claude', client: 'claude', notes: [noteIdFor(0, 0)] },
    { receipt_id: 'rcpt-local-codex', session_id: 'loc-sess-codex', prompt_id: 'c2222222-2222-4222-8222-222222222222', client: 'codex', notes: [noteIdFor(0, 1)] },
    { receipt_id: 'rcpt-local-norec', session_id: 'loc-sess-norec', prompt_id: 'loc-prompt-norec', client: 'claude', notes: [] },
    { receipt_id: 'rcpt-local-gemini', session_id: 'loc-sess-gemini', prompt_id: 'loc-prompt-gemini', client: 'gemini', notes: [] }, ];
  const turnOf = (index) => {
    const receiptId = `rcpt-syn-${index}`; const declined = index >= DELIVERED_N;
    return {
      receipt_id: receiptId, session_id: `syn-sess-${index % 400}`, prompt_id: `prompt-${receiptId}`,
      client: index % 7 === 0 ? 'codex' : 'claude', plan_outcome: declined ? 'declined' : 'planned',
      at_ms: FREEZE_MS - (DELIVERED_N + DECLINED_N - index) * 60000, injected: Array.from({ length: 5 }, (_, slot) => noteIdFor(index, slot)), shadow: Array.from({ length: 5 }, (_, slot) => noteIdFor(index, slot + 5)), };
  };
  const TURNS = Array.from({ length: DELIVERED_N + DECLINED_N }, (_, index) => turnOf(index));
  const turnByReceipt = new Map(TURNS.map((turn) => [turn.receipt_id, turn]));
  let brain = null;
  S.before(async () => { fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    // `cloneDb` copies the template to `path.join(brainDir, name)`; it needs the directory to exist.
    fs.mkdirSync(brainDir, { recursive: true });
    // ── the synthetic CTM ledger (read-only to the freezer) ─────────────────────────────────────
    const Database = require('better-sqlite3'); const db = new Database(ledgerPath);
    try { db.exec(LEDGER_DDL);
      const insert = db.prepare(LEDGER_INSERT);
      for (const turn of TURNS) { insert.run({
          receipt_id: turn.receipt_id, session_id: turn.session_id, prompt_id: turn.prompt_id, client: turn.client, arm: 'inject', outcome: 'delivered', note_ids_json: JSON.stringify(turn.injected), at_ms: turn.at_ms, plan_outcome: turn.plan_outcome, });
        // The shadow SIBLING: same session / prompt, its own derived receipt key (the store's own rule).
        insert.run({
          receipt_id: `${turn.receipt_id}#shadow`, session_id: turn.session_id, prompt_id: turn.prompt_id, client: turn.client, arm: 'shadow', outcome: 'selected', note_ids_json: JSON.stringify(turn.shadow), at_ms: turn.at_ms, plan_outcome: null, });
      }
      // Two turns the freezer must DROP: one unjoinable (no reader row) and one with no prompt text.
      insert.run({ receipt_id: 'rcpt-syn-unjoinable', session_id: 'syn-sess-x', prompt_id: 'prompt-rcpt-syn-unjoinable', client: 'claude', arm: 'inject', outcome: 'delivered', note_ids_json: '[]', at_ms: FREEZE_MS, plan_outcome: 'planned' });
      insert.run({ receipt_id: 'rcpt-syn-blank', session_id: 'syn-sess-y', prompt_id: 'prompt-rcpt-syn-blank', client: 'claude', arm: 'inject', outcome: 'delivered', note_ids_json: '[]', at_ms: FREEZE_MS, plan_outcome: 'planned' });
      // One turn whose pooled note carries an OLD rubric version in the BRAIN: KEPT and re-judged, never a
      // rubric-mismatch drop. Its `at_ms` is the LATEST, so it never displaces `turns[0]`.
      insert.run({ receipt_id: 'rcpt-syn-stale', session_id: 'syn-sess-z', prompt_id: 'prompt-rcpt-syn-stale', client: 'claude', arm: 'inject', outcome: 'delivered', note_ids_json: JSON.stringify(STALE_POOL), at_ms: FREEZE_MS, plan_outcome: 'planned' });
      insert.run({ receipt_id: 'rcpt-syn-stale#shadow', session_id: 'syn-sess-z', prompt_id: 'prompt-rcpt-syn-stale', client: 'claude', arm: 'shadow', outcome: 'selected', note_ids_json: JSON.stringify(STALE_SHADOW), at_ms: FREEZE_MS, plan_outcome: null });
      // The SHADOW-ONLY row — no `inject` sibling, `arm='shadow'`, the withheld ids in
      // `note_ids_json`. Earliest `at_ms`, so it sorts first and stratifies into the declined class.
      insert.run({ receipt_id: SHADOW_ONLY_RECEIPT, session_id: 'syn-sess-withheld', prompt_id: 'prompt-syn-withheld', client: 'claude', arm: 'shadow', outcome: 'selected', note_ids_json: JSON.stringify(WITHHELD_IDS), at_ms: FREEZE_MS - 25000000, plan_outcome: null });
      // The LOCAL reader's transcript table, its two mappings (the claude row by
      // `agent_session_id`, the codex row only by `ctm_session_id`), and its four rows (see LOCAL_ROWS).
      fs.writeFileSync(LOCAL_JSONL, [
        JSON.stringify({ type: 'user', promptId: 'loc-prompt-claude', message: { content: LOCAL_PROMPT } }),
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'local claude reply' }] } }),
        JSON.stringify({ type: 'user', promptId: 'loc-prompt-next', message: { content: 'local next prompt' } })].join('\n') + '\n');
      db.exec('CREATE TABLE transcript_files (agent_session_id TEXT, ctm_session_id TEXT, jsonl_path TEXT)');
      db.prepare('INSERT INTO transcript_files VALUES (?, ?, ?)').run('loc-sess-claude', '', LOCAL_JSONL);
      db.prepare('INSERT INTO transcript_files VALUES (?, ?, ?)').run('', 'loc-sess-codex', CODEX_ROLLOUT);
      for (let index = 0; index < LOCAL_ROWS.length; index += 1) { const row = LOCAL_ROWS[index];
        insert.run({ receipt_id: row.receipt_id, session_id: row.session_id, prompt_id: row.prompt_id, client: row.client, arm: 'inject', outcome: 'delivered', note_ids_json: JSON.stringify(row.notes), at_ms: FREEZE_MS - LOCAL_AGE_MS - index * 60000, plan_outcome: 'planned' });
      }
    } finally { db.close();
    }
    // The small window ledger (WIN_ROWS) — its own file, so no other test's counts move.
    fs.mkdirSync(path.dirname(WIN_LEDGER), { recursive: true });
    const winDb = new Database(WIN_LEDGER);
    try { winDb.exec(LEDGER_DDL);
      const winInsert = winDb.prepare(LEDGER_INSERT);
      for (const row of WIN_ROWS) winInsert.run({ ...row, note_ids_json: JSON.stringify(row.notes) });
    } finally { winDb.close(); }
    // ── the synthetic temp brain: one knowledge row per pooled note id ──────────────────────────
    const notes = []; const seenNote = new Set();
    for (const turn of TURNS) { for (const id of [...turn.injected, ...turn.shadow]) {
        if (seenNote.has(id)) continue;
        seenNote.add(id);
        notes.push({
          id, key: `freeze-${id}`, type: 'fact', scope_kind: 'repository', repository_id: 'syn-repo', created_at_ms: FREEZE_MS - 86400000, summary: noteTextFor(id), body: noteTextFor(id), });
      }
    }
    // The stale turn's own pool (its other 4 injected ids + its 5 shadow ids) needs brain
    // rows too — without them the judge sees a partial pool and the turn drops as `unlabelled`.
    for (const id of [...STALE_POOL, ...STALE_SHADOW]) {
      notes.push({ id, key: `freeze-${id}`, type: 'fact', scope_kind: 'repository', repository_id: 'syn-repo', created_at_ms: FREEZE_MS - 86400000, summary: noteTextFor(id), body: noteTextFor(id) });
    }
    // The withheld ids need brain rows so the judge is shown them.
    for (const id of WITHHELD_IDS) {
      notes.push({ id, key: `freeze-${id}`, type: 'fact', scope_kind: 'repository', repository_id: 'syn-repo', created_at_ms: FREEZE_MS - 86400000, summary: noteTextFor(id), body: noteTextFor(id) });
    }
    // The stale-rubric verdict enters the BRAIN (the suppression reader's own table), through the corpus
    // helper's write door — never a hand-written INSERT this lane would have to keep in sync with the schema.
    brain = await S.corpus.buildTempBrain(brainDir, { notes, verdicts: [{ note_id: STALE_NOTE, relevance: 'irrelevant', judged_at_ms: FREEZE_MS - 1000,
        receipt_id: 'rcpt-syn-stale', session_id: 'syn-sess-z', rubric_version: 1, }], });
  });
  S.after(() => { try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed */ }
    fs.rmSync(root, { recursive: true, force: true });
  });
  /** The turn reader: the synthetic prompt/reply per receipt (the CTM reader's own three fields).
   *  `rcpt-syn-blank` reads back with no prompt text, `rcpt-syn-stale` reads back normally (its pooled note
   *  carries the old rubric), and `rcpt-syn-unjoinable` has no reader row at all — a row it cannot join. */
  const EXTRA_TURNS = new Map([ ['rcpt-syn-blank', { prompt_text: '', reply_text: '', next_prompt_text: '' }],
    ['rcpt-syn-stale', { prompt_text: `${PROMPT_MARKER} a stale-rubric turn`, reply_text: '', next_prompt_text: '' }],
  ]);
  function readTurn({ receiptId }) { const extra = EXTRA_TURNS.get(receiptId);
    if (extra) return Promise.resolve(extra);
    // The shadow-only turn's text (read by receipt like any other row).
    if (receiptId === SHADOW_ONLY_RECEIPT) return Promise.resolve({ prompt_text: `${PROMPT_MARKER} withheld everything`, reply_text: '', next_prompt_text: '' });
    const turn = turnByReceipt.get(receiptId);
    if (!turn) return Promise.resolve({ error: 'turn_not_found' });
    return Promise.resolve({
      prompt_text: `${PROMPT_MARKER} what did we decide about ${turn.receipt_id}?`, reply_text: 'we decided it earlier', next_prompt_text: '', });
  }
  /** The planner seam: always plan one query (the injected stub shape). */
  const planStub = async () => ({ content: JSON.stringify({ need_memory: true, queries: ['memory'] }) });
  const verifyStub = S.withholdAllStub;
  const judgeComplete = psearchStub.judgeStub((id) => (/-(9)$/.test(id) ? 'irrelevant' : (/-(3)$/.test(id) ? 'partial' : 'relevant')));
  const crossComplete = psearchStub.judgeStub(() => 'relevant');
  function depsFor(extra = {}) { return {
      brain, readTurn, ledgerPath, planComplete: planStub, verifyComplete: verifyStub,
      judgeComplete, crossComplete, judgeModel: 'model-judge', crossModel: 'model-cross',
      codeSha: 'sha-fixture', now: () => FREEZE_MS, Database: require('better-sqlite3'), ...extra, };
  }
  // ── The freeze CLI's own refusals and file modes ──────────────────────────────────────────────
  S.it('refuses an --out inside a git work tree (exit 3, "refused path") and writes nothing', async () => {
    const inside = path.join(S.__dirname, '..', 'tmp-freeze-refused'); const out = S.capture(); const errOut = S.capture();
    const code = await S.freezeBin.main(['--out', inside], depsFor({ output: out, err: errOut }));
    assert.equal(code, S.freezeMod.EXIT.refusedPath, `exit code: ${errOut.read()}`);
    assert.match(errOut.read(), /refused path/); assert.equal(fs.existsSync(inside), false, 'nothing may be created inside the work tree'); assert.equal(out.read(), '', 'no summary for a refused path');
  });
  S.it('with no model seam the REAL judge resolvers run; an unresolved model is exit 1, never a crash', async () => {
    const errOut = S.capture(); const code = await S.freezeBin.main(['--out', path.join(root, 'unresolved-set')], depsFor({ judgeModel: undefined, crossModel: undefined, output: S.capture(), err: errOut }));
    assert.equal(code, S.freezeMod.EXIT.error, errOut.read()); assert.match(errOut.read(), /model unresolved/);
  });
  S.it('creates the set dir 0700 and its files 0600', async () => { const dir = path.join(root, 'modes-set');
    const code = await S.freezeBin.main(['--out', dir, '--since-days', String(LEDGER_WINDOW_DAYS), '--target-turns', String(DELIVERED_N + DECLINED_N)],
      depsFor({ output: S.capture(), err: S.capture() }));
    assert.equal(code, S.freezeMod.EXIT.ok, 'the synthetic window is large enough'); assert.equal(fs.statSync(dir).mode & 0o777, 0o700, 'dir mode');
    for (const file of ['manifest.json', 'turns.jsonl', 'corpus.jsonl', 'verdicts.jsonl', 'cassette.jsonl']) {
      assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600, `${file} mode`);
    }
    for (const sub of ['cards', 'labels', 'baselines', 'runs']) {
      assert.equal(fs.statSync(path.join(dir, sub)).mode & 0o777, 0o700, `${sub}/ mode`);
    }
  });
  // ── The frozen set's counts and its shortfall ─────────────────────────────────────────────────
  S.it('counts equal the file line counts, dropped turns are listed, each pool is labelled', async () => {
    const dir = path.join(root, 'main-set'); const out = S.capture();
    // A target ABOVE the fixture's row count, so the quota never truncates the delivered tail (the stale-rubric turn sorts last among them and is one this test asserts on).
    const code = await S.freezeBin.main(['--out', dir, '--since-days', String(LEDGER_WINDOW_DAYS), '--target-turns', String(DELIVERED_N + DECLINED_N + 100)],
      depsFor({ output: out, err: S.capture() }));
    assert.equal(code, S.freezeMod.EXIT.ok, `set is large enough: ${out.read()}`);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const count = (name) => (fs.existsSync(path.join(dir, name))
      ? fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter((line) => line.trim()).length : 0);
    assert.equal(manifest.counts.turns, count('turns.jsonl'), 'turns'); assert.equal(manifest.counts.corpus, count('corpus.jsonl'), 'corpus');
    assert.equal(manifest.counts.verdicts, count('verdicts.jsonl'), 'verdicts'); assert.equal(manifest.counts.cassette, count('cassette.jsonl'), 'cassette');
    assert.equal(manifest.counts.turns, manifest.counts.by_split.tune + manifest.counts.by_split.holdout, 'splits partition the turns');
    assert.ok(manifest.counts.by_split.tune >= S.freezeMod.MIN_SPLIT_N, `tune n=${manifest.counts.by_split.tune}`);
    assert.ok(manifest.counts.by_split.holdout >= S.freezeMod.MIN_SPLIT_N, `holdout n=${manifest.counts.by_split.holdout}`);
    // Every skipped turn is listed by reason. The stale-rubric turn is NOT skipped any more — the reason stays in the closed set with an empty count (manifest shape stable).
    assert.deepEqual(manifest.counts.dropped_by_reason.unjoinable, ['rcpt-syn-unjoinable']); assert.deepEqual(manifest.counts.dropped_by_reason.no_text, ['rcpt-syn-blank']);
    assert.deepEqual(manifest.counts.dropped_by_reason.rubric_mismatch, []); assert.equal(manifest.counts.dropped_total, 2);
    // The writer's output loads through the reader it shipped (or the extension is compatible).
    const frozen = S.corpus.loadFrozen(dir, { split: 'all' });
    assert.equal(frozen.turns.length, manifest.counts.turns); assert.equal(frozen.manifest.set_id, 'main-set');
    // The stale-rubric turn is KEPT and re-judged at freeze time.
    const staleTurn = frozen.turns.find((turn) => turn.original.injected_ids.includes(STALE_NOTE));
    assert.ok(staleTurn, 'the stale-rubric turn is frozen, not dropped'); assert.equal(typeof staleTurn.labels.notes[STALE_NOTE].judge, 'string', 're-judged at freeze');
    assert.equal(manifest.counts.turn_class.withheld >= 1, true, 'the shadow-only turn is counted');
    // Every turn carries gold needed plus per-note labels for its WHOLE pool (depth 10).
    for (const turn of frozen.turns) {
      assert.equal(turn.split === 'tune' || turn.split === 'holdout', true, `split of ${turn.turn_key}`); assert.equal(typeof turn.labels.needed.judge, 'string', 'gold needed from the judge');
      assert.equal(turn.labels.needed.gold, turn.labels.needed.judge, 'gold is the judge label with no blind labels');
      const ids = Object.keys(turn.labels.notes);
      // A withheld turn pools its withheld ids + whatever the replay recalls (≤ 10); every delivered turn pools the full ledger depth (5 injected + 5 shadow).
      if (turn.original.turn_class === 'withheld') {
        assert.ok(ids.length >= 1 && ids.length <= POOL_SIZE, `withheld pool 1..10, got ${ids.length}`);
        for (const id of WITHHELD_IDS) assert.ok(ids.includes(id), `${id} must be pooled on the withheld turn`);
      } else {
        assert.equal(ids.length, POOL_SIZE, `pool depth must be 10, got ${ids.length}`);
      }
      for (const id of ids) { const note = turn.labels.notes[id];
        assert.equal(typeof note.judge, 'string', `${id}: judge label`); assert.equal(typeof note.cross, 'string', `${id}: cross label`);
        assert.deepEqual(note.blind, [], `${id}: no blind labels imported yet`); assert.equal(typeof note.gold_useful, 'boolean', `${id}: gold_useful`);
        assert.equal(note.gold_source, 'judge'); assert.equal(note.origin, 'pool');
      }
      // The qrels the metrics read are derived from that block.
      const qrels = frozen.qrels.get(turn.turn_key);
      assert.equal(qrels.needed, 'yes'); assert.equal(Object.keys(qrels.labels).length, ids.length, 'the qrels carry exactly the turn own pool');
    }
    // The pool is the ledger's own ids: 5 injected then 5 shadow, deduped in first-seen order.
    const first = frozen.turns[0];
    assert.equal(first.original.injected_ids.length, 5, 'the inject row ids ride the record');
    const ledgerTurn = TURNS.find((turn) => turn.injected.join('|') === first.original.injected_ids.join('|'));
    assert.ok(ledgerTurn, 'the injected ids are the ledger row ids, not invented by the freezer'); assert.equal(Object.keys(first.labels.notes).length, 10, 'POOL_DEPTH=10 = 5 injected + 5 shadow');
    // Codex turns are frozen exactly like Claude ones: the client rides the record.
    assert.ok(frozen.turns.some((turn) => turn.client === 'codex'), 'a codex turn is in the set');
  });
  S.it('exits 2 and names the shortfall when a split is below MIN_SPLIT_N', async () => {
    const dir = path.join(root, 'short-set'); const out = S.capture();
    const code = await S.freezeBin.main(['--out', dir, '--since-days', String(LEDGER_WINDOW_DAYS), '--target-turns', '20'],
      depsFor({ output: out, err: S.capture() }));
    assert.equal(code, S.freezeMod.EXIT.tooFewTurns); assert.match(out.read(), /SHORTFALL/, 'the summary names the shortfall'); assert.match(out.read(), /tune|holdout|total/, 'the shortfall names the split');
  });
  // ── Blind cards and imported labels ───────────────────────────────────────────────────────────
  S.it('--export-cards writes blind cards with no judge label; --import-labels rejects malformed labels', async () => {
    const dir = path.join(root, 'cards-set'); const out = S.capture();
    assert.equal(await S.freezeBin.main(
      ['--out', dir, '--since-days', String(LEDGER_WINDOW_DAYS), '--target-turns', String(DELIVERED_N + DECLINED_N), '--export-cards', '80'],
      depsFor({ output: out, err: S.capture() }), ), S.freezeMod.EXIT.ok);
    const cards = JSON.parse(fs.readFileSync(path.join(dir, 'cards', 'blind-cards.json'), 'utf8'));
    assert.ok(cards.items.length > 0 && cards.items.length <= S.freezeMod.LABEL_CARDS, `n=${cards.items.length}`);
    const cardText = JSON.stringify(cards);
    for (const forbidden of ['"relevance"', '"needed"', '"judge"', '"gold_label"']) {
      assert.equal(cardText.includes(forbidden), false, `a blind card must not carry ${forbidden}`);
    }
    // The stratification is the review CLI's own: half the cards whose pool carries a bad label.
    assert.ok(cards.items.every((item) => item.notes.every((note) => typeof note.note_id === 'string')));
    // A malformed payload is rejected through the review CLI's validateLabels.
    const badPath = path.join(root, 'bad-labels.json');
    fs.writeFileSync(badPath, JSON.stringify({ labels: [{ receipt_id: cards.items[0].receipt_id, needed: 'maybe', notes: [] }] }));
    const errOut = S.capture();
    const badCode = await S.freezeBin.main(['--out', dir, '--import-labels', badPath], depsFor({ output: S.capture(), err: errOut }));
    assert.equal(badCode, S.freezeMod.EXIT.error); assert.match(errOut.read(), /needed must be one of/);
    // A well-formed payload is folded in as `blind` and recomputes gold.
    const goodId = cards.items[0].notes[0].note_id; const goodPath = path.join(root, 'good-labels.json');
    fs.writeFileSync(goodPath, JSON.stringify({ labels: [{
        receipt_id: cards.items[0].receipt_id, needed: 'yes',
        notes: cards.items[0].notes.map((note) => ({ note_id: note.note_id, relevance: 'irrelevant', usage: 'ignored' })), }], }));
    const goodOut = S.capture();
    assert.equal(await S.freezeBin.main(['--out', dir, '--import-labels', goodPath], depsFor({ output: goodOut, err: S.capture() })), S.freezeMod.EXIT.ok); assert.match(goodOut.read(), /imported labels/);
    const turns = fs.readFileSync(path.join(dir, 'turns.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const imported = turns.find((turn) => turn.turn_key === cards.items[0].receipt_id);
    assert.deepEqual(imported.labels.notes[goodId].blind, ['irrelevant'], 'the label enters the blind list');
    assert.equal(imported.labels.notes[goodId].gold_label, 'irrelevant', 'the blind label wins over the judge'); assert.equal(imported.labels.notes[goodId].gold_source, 'blind');
  });
  // ── Stdout hygiene and the synthetic sources ──────────────────────────────────────────────────
  S.it('stdout carries no prompt or note text — counts, ids and hashes only', async () => {
    const dir = path.join(root, 'quiet-set'); const out = S.capture();
    const code = await S.freezeBin.main(['--out', dir, '--since-days', String(LEDGER_WINDOW_DAYS), '--target-turns', String(DELIVERED_N + DECLINED_N)],
      depsFor({ output: out, err: S.capture() }));
    assert.equal(code, S.freezeMod.EXIT.ok);
    const text = out.read();
    assert.equal(text.includes(PROMPT_MARKER), false, 'no prompt text on stdout'); assert.equal(text.includes(NOTE_MARKER), false, 'no note text on stdout');
    assert.equal(text.includes('what did we decide'), false, 'no prompt text on stdout');
    // ...and it does carry the counts and the set identity.
    assert.match(text, /turns=\d+/); assert.match(text, /split_salt=memory-recall-set/); assert.match(text, /rubric_version=\d+/);
  });
  S.it('everything above ran over a synthetic CTM ledger and a synthetic temp brain', async () => {
    // The two fixture sources: a temp sqlite ledger (built in `before`) and a `cloneDb` temp brain.
    assert.ok(fs.existsSync(ledgerPath), 'the synthetic ledger exists'); assert.ok(ledgerPath.startsWith(os.tmpdir()), 'the ledger is in a temp dir');
    assert.equal(brain.getDb().prepare('SELECT COUNT(*) AS n FROM knowledge').get().n > 0, true);
    // The pools were read from the ledger rows, not invented by the freezer.
    const rows = require('../../../bin/memory-retrieval-replay').readLedgerRows(ledgerPath, { days: LEDGER_WINDOW_DAYS });
    assert.ok(rows.length >= DELIVERED_N, `ledger rows: ${rows.length}`);
    const shadows = S.freezeBin.readShadowRows(ledgerPath, { days: LEDGER_WINDOW_DAYS });
    assert.ok(shadows.size >= DELIVERED_N, `shadow siblings: ${shadows.size}`);
    const byReceipt = S.freezeBin.shadowIdsByReceipt(rows, shadows);
    assert.equal(byReceipt.get('rcpt-syn-0').length, 5, 'the shadow sibling joins by session/prompt');
  });
  S.it('names its thresholds as exported constants with the doc as their source', () => { assert.equal(S.freezeMod.POOL_DEPTH, 10);
    assert.equal(S.freezeMod.POOL_SHADOW_CAP, S.runner.RECALL_K, 'the shadow cap is the broker recall limit'); assert.equal(S.freezeMod.MIN_SPLIT_N, 100, '= gonogo CLAIM_N');
    assert.equal(S.freezeMod.LABEL_CARDS, 80, '= the precision-80 card count'); assert.equal(S.freezeMod.DEFAULT_SINCE_DAYS, 14);
    assert.equal(S.freezeMod.DEFAULT_TARGET_TURNS, 400); assert.equal(S.freezeMod.DEFAULT_DECLINED_SHARE, 0.25);
    assert.deepEqual( Object.values(S.freezeMod.EXIT).sort(), [0, 1, 2, 3], 'exit codes', );
    assert.equal(S.freezeMod.DIR_MODE, 0o700, 'dir mode'); assert.equal(S.freezeMod.FILE_MODE, 0o600, 'file mode');
    // The split is content-blind and session-clustered: same salt+session → same split, always. `eval/eval-splits.js:41#shortHash` is the hash source; `freeze.js` reproduces the definition and the pinned digest holds the two together.
    assert.equal(S.freezeMod.shortHash('memory-recall-set'), 'aaec24bfc5abee34', 'shortHash parity'); assert.equal(S.freezeMod.splitFor('s', 'a'), S.freezeMod.splitFor('s', 'a'));
    assert.notEqual(S.freezeMod.splitFor('s', 'a'), S.freezeMod.splitFor('s2', 'a'));
  });
  S.it('JOIN-MARKER: turn keys are opaque, stable hashes (no session or receipt text leaks)', async () => { const dir = path.join(root, 'keys-set');
    await S.freezeBin.main(['--out', dir, '--since-days', String(LEDGER_WINDOW_DAYS), '--target-turns', '20'], depsFor({ output: S.capture(), err: S.capture() }));
    const turns = fs.readFileSync(path.join(dir, 'turns.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    for (const turn of turns) {
      assert.match(turn.turn_key, /^turn-[0-9a-f]{16}$/, `opaque turn key: ${turn.turn_key}`); assert.equal(turn.turn_key.includes(turn.session_key), false, 'the key is not the session text');
    }
  });
  // ── The freezer fails closed and actually labels ───────────────────────────────────────────────
  const freezeSmall = (dir, extra) => S.freezeBin.main( ['--out', dir, '--since-days', String(LEDGER_WINDOW_DAYS), '--target-turns', '20'],
    depsFor({ output: S.capture(), err: S.capture(), ...extra }), );
  const throwOnce = (stub, message) => { let n = 0;
    const fn = async (args) => { n += 1; if (n === 1) throw Object.assign(new Error(message), { code: message }); return stub(args); };
    fn.calls = [];
    return fn;
  };
  const alwaysThrow = (message) => async () => { throw Object.assign(new Error(message), { code: message }); };
  S.it('a throwing judge seam drops that turn as judge_error, never frozen with null labels', async () => {
    const dir = path.join(root, 'judge-throw');
    assert.equal(await freezeSmall(dir, { judgeComplete: throwOnce(judgeComplete, 'judge_provider_down') }), S.freezeMod.EXIT.tooFewTurns);
    const manifest = S.readManifest(dir);
    assert.deepEqual(manifest.counts.dropped_by_reason.judge_error.length, 1, 'dropped as judge_error'); assert.equal(manifest.counts.first_error_class.judge_error, 'judge_provider_down');
    assert.equal(manifest.counts.turns, 19, 'the other turns still freeze');
    for (const turn of S.readTurns(dir)) for (const note of Object.values(turn.labels.notes)) {
      assert.equal(typeof note.judge, 'string', 'no null judge label on a frozen turn');
    }
  });
  S.it('a throwing cross seam drops that turn as cross_error', async () => { const dir = path.join(root, 'cross-throw');
    assert.equal(await freezeSmall(dir, { crossComplete: throwOnce(crossComplete, 'cross_provider_down') }), S.freezeMod.EXIT.tooFewTurns);
    const manifest = S.readManifest(dir);
    assert.equal(manifest.counts.dropped_by_reason.cross_error.length, 1); assert.equal(manifest.counts.first_error_class.cross_error, 'cross_provider_down');
  });
  S.it('a throwing planner seam drops that turn as replay_error', async () => { const dir = path.join(root, 'planner-throw');
    assert.equal(await freezeSmall(dir, { planComplete: throwOnce(planStub, 'planner_provider_down') }), S.freezeMod.EXIT.tooFewTurns);
    const manifest = S.readManifest(dir);
    assert.equal(manifest.counts.dropped_by_reason.replay_error.length, 1); assert.equal(manifest.counts.first_error_class.replay_error, 'planner_provider_down');
  });
  S.it('the first ABORT_PROBE_N turns failing one error class abort with exit 1 naming the class and seams', async () => {
    const dir = path.join(root, 'abort'); const errOut = S.capture();
    const code = await S.freezeBin.main(['--out', dir, '--since-days', String(LEDGER_WINDOW_DAYS), '--target-turns', '20'],
      depsFor({ judgeComplete: alwaysThrow('judge_credentials_missing'), output: S.capture(), err: errOut }));
    assert.equal(code, S.freezeMod.EXIT.error, `exit 1: ${errOut.read()}`); assert.match(errOut.read(), /error_class=judge_credentials_missing/); assert.match(errOut.read(), /seams=judge/);
    assert.equal(fs.existsSync(path.join(dir, 'manifest.json')), false, 'nothing is written on an abort');
  });
  // ── The judge calls route by TASK, fallback-served labels fail closed, served evidence ─────────────
  /** A stub whose response carries the `completeForRole` evidence fields (providerId/model/fallbackFrom),
   *  sharing the inner stub's `calls` array so a routing assertion still sees every call. */
  const servedStub = (stub, served) => { const fn = async (args) => ({ ...(await stub(args)), ...served });
    fn.calls = stub.calls; return fn;
  };
  /** Fallback-served on the FIRST call only, so exactly one turn drops and the rest still freeze. */
  const fallbackOnce = (stub, served = { providerId: 'zai-default', model: 'glm-5.3', fallbackFrom: 'anthropic' }) => {
    let n = 0; const fn = async (args) => { n += 1; const r = await stub(args); return n === 1 ? { ...r, ...served } : r; };
    fn.calls = stub.calls; return fn;
  };
  S.it('frozen labels carry the freezer\'s own card version, never judge.RUBRIC_VERSION', async () => {
    const judgeMod = require('../../../memory/memory-judge'); const saved = judgeMod.RUBRIC_VERSION; judgeMod.RUBRIC_VERSION = saved + 97;
    try { assert.equal((await S.freezeMod.freezeSet({ rows: [], readTurn: async () => null })).manifest.rubric_version, S.freezeMod.FREEZE_CARD_VERSION);
      assert.equal(S.freezeMod.modelRowsFor({ turn_key: 't', session_key: 's', ts_ms: 0, labels: { notes: {}, needed: {} } })[0].rubric_version, 2);
    } finally { judgeMod.RUBRIC_VERSION = saved; }
  });
  const strStub = (stub) => async (args) => (await stub(args)).content;
  S.it('the judge/cross calls carry the TASK not a `model`; counts.served/fallback come from the responses', async () => {
    const dir = path.join(root, 'routing');
    const jSeam = servedStub(psearchStub.judgeStub(() => 'relevant'), { providerId: 'zai-default', model: 'glm-5.3', fallbackFrom: null });
    const cSeam = servedStub(psearchStub.judgeStub(() => 'relevant'), { providerId: 'anthropic-direct', model: 'claude-opus-5-5', fallbackFrom: null });
    assert.equal(await freezeSmall(dir, { judgeComplete: jSeam, crossComplete: cSeam }), S.freezeMod.EXIT.tooFewTurns);
    assert.equal(jSeam.calls[0].task, 'memory-judge', 'the judge routes by TASK');
    assert.equal(cSeam.calls[0].task, 'memory-judge-cross', 'the cross routes by its OWN task');
    for (const call of [...jSeam.calls, ...cSeam.calls]) assert.equal('model' in call, false, 'no `model` key is ever passed');
    const m = S.readManifest(dir).counts;
    assert.deepEqual(m.served.judge, { 'zai-default|glm-5.3': jSeam.calls.length });
    assert.deepEqual(m.served.cross, { 'anthropic-direct|claude-opus-5-5': cSeam.calls.length });
    assert.deepEqual(m.fallback, { planner: 0, verifier: 0, judge: 0, cross: 0 });
    // A plain-string response carries no provider/model, so counts.served stays EMPTY for that seam.
    const sDir = path.join(root, 'string');
    await freezeSmall(sDir, { judgeComplete: strStub(judgeComplete), crossComplete: strStub(crossComplete) });
    assert.deepEqual(S.readManifest(sDir).counts.served.judge, {}, 'a string response is never attributed to a model');
    assert.deepEqual(S.readManifest(sDir).counts.served.cross, {});
  });
  S.it('a fallback-served judge or cross response is NOT that judge\'s label — dropped as served_by_fallback', async () => {
    const jDir = path.join(root, 'judge-fallback');
    assert.equal(await freezeSmall(jDir, { judgeComplete: fallbackOnce(judgeComplete) }), S.freezeMod.EXIT.tooFewTurns);
    const jm = S.readManifest(jDir).counts;
    assert.equal(jm.dropped_by_reason.judge_error.length, 1, 'the fallback-served turn drops as judge_error');
    assert.equal(jm.first_error_class.judge_error, S.freezeMod.SERVED_BY_FALLBACK); assert.equal(jm.fallback.judge, 1);
    assert.equal(jm.served.judge['zai-default|glm-5.3'], 1, 'the served provider|model is recorded');
    const cDir = path.join(root, 'cross-fallback');
    assert.equal(await freezeSmall(cDir, { crossComplete: fallbackOnce(crossComplete) }), S.freezeMod.EXIT.tooFewTurns);
    const cm = S.readManifest(cDir).counts;
    assert.equal(cm.dropped_by_reason.cross_error.length, 1, 'the fallback-served turn drops as cross_error');
    assert.equal(cm.first_error_class.cross_error, S.freezeMod.SERVED_BY_FALLBACK);
  });
  S.it('ABORT_PROBE_N turns failing ONE class across the planner and judge seams abort with exit 1', async () => {
    const dir = path.join(root, 'abort-split'); const errOut = S.capture();
    // The planner throws on odd CALLS, so a turn whose planner succeeded then has its JUDGE throw: the first ten attempts alternate planner/judge with one shared class — the old same-seam rule never hit.
    let n = 0;
    const planAuth = async () => { n += 1; if (n % 2 === 1) throw Object.assign(new Error('auth_missing'), { code: 'auth_missing' }); return planStub(); };
    const judgeAuth = async () => { throw Object.assign(new Error('auth_missing'), { code: 'auth_missing' }); };
    const code = await S.freezeBin.main(['--out', dir, '--since-days', String(LEDGER_WINDOW_DAYS), '--target-turns', '20'],
      depsFor({ planComplete: planAuth, judgeComplete: judgeAuth, output: S.capture(), err: errOut }));
    assert.equal(code, S.freezeMod.EXIT.error, `exit 1: ${errOut.read()}`);
    assert.match(errOut.read(), /error_class=auth_missing/); assert.match(errOut.read(), /seams=judge,planner/);
    assert.equal(fs.existsSync(path.join(dir, 'manifest.json')), false, 'nothing is written on an abort');
  });
  S.it('an empty judge reply earns NO re-ask and drops the turn with class `empty`', async () => {
    const dir = path.join(root, 'empty-reply'); let n = 0;
    const emptyFirst = async (args) => { n += 1; return n === 1 ? { content: '' } : judgeComplete(args); };
    assert.equal(await freezeSmall(dir, { judgeComplete: emptyFirst }), S.freezeMod.EXIT.tooFewTurns);
    const m = S.readManifest(dir).counts;
    assert.equal(m.dropped_by_reason.judge_error.length, 1); assert.equal(m.first_error_class.judge_error, S.freezeMod.EMPTY_REPLY);
    assert.equal(n, 20, 'exactly one judge call per turn — an empty reply is never re-asked');
  });
  S.it('a shadow-only `sh-` row (verifier withheld all) is read, declined-stratified and frozen', async () => {
    const dir = path.join(root, 'withheld');
    assert.equal(await freezeSmall(dir, {}), S.freezeMod.EXIT.tooFewTurns);
    const m = S.readManifest(dir).counts;
    assert.equal(m.turn_class.withheld, 1, 'the withheld turn is counted');
    assert.ok(m.declined_seen >= 1, 'it is stratified into the declined class');
    const turn = S.readTurns(dir).find((t) => t.original.turn_class === S.freezeMod.WITHHELD_TURN_CLASS);
    assert.ok(turn, 'the shadow-only turn is frozen'); assert.deepEqual(turn.original.injected_ids, [], 'nothing was delivered for it');
    for (const id of WITHHELD_IDS) assert.ok(id in turn.labels.notes, `${id} is pooled on the withheld turn`);
    // The bin reads it straight off the ledger by its `sh-` receipt prefix.
    const raw = S.freezeBin.readShadowOnlyRows(ledgerPath, { days: LEDGER_WINDOW_DAYS });
    assert.equal(raw.length, 1); assert.equal(raw[0].receipt_id, SHADOW_ONLY_RECEIPT);
    assert.equal(raw[0].turn_class, 'withheld');
  });
  S.it('on success every frozen turn is fully labelled; cassette, code_sha and both models are set', async () => {
    const dir = path.join(root, 'labelled'); const jSeam = psearchStub.judgeStub((id) => (/-(9)$/.test(id) ? 'irrelevant' : 'relevant'));
    const cSeam = psearchStub.judgeStub(() => 'relevant');
    // A planner query that matches the fixture note text, so the recall returns candidates and the VERIFIER is reached — the cassette then carries both arms' rows, not planner rows only.
    const planMatching = async () => ({ content: JSON.stringify({ need_memory: true, queries: [NOTE_MARKER] }) });
    const code = await freezeSmall(dir, { judgeComplete: jSeam, crossComplete: cSeam, planComplete: planMatching });
    assert.equal(code, S.freezeMod.EXIT.tooFewTurns, 'a small set is written, then exit 2 (shortfall)');
    const manifest = S.readManifest(dir);
    assert.equal(typeof manifest.code_sha, 'string', 'code_sha is set'); assert.ok(manifest.code_sha.length > 0);
    assert.equal(manifest.judge_model, 'model-judge'); assert.equal(manifest.cross_model, 'model-cross');
    // The two seams are DIFFERENT roles, and the TASK — never a `model` — selects the registry row.
    assert.equal(jSeam.calls[0].task, 'memory-judge'); assert.equal('model' in jSeam.calls[0], false, 'no model key on the judge call');
    assert.equal(cSeam.calls[0].task, 'memory-judge-cross');
    assert.equal('model' in cSeam.calls[0], false, 'no model key on the cross call');
    // The cassette is non-empty, with one row per recorded planner and verifier call.
    const cassette = fs.readFileSync(path.join(dir, 'cassette.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.ok(cassette.length > 0, 'the cassette is non-empty');
    assert.equal(cassette.filter((row) => row.role === 'planner').length, manifest.counts.calls.planner);
    assert.equal(cassette.filter((row) => row.role === 'verifier').length, manifest.counts.calls.verifier);
    assert.deepEqual([...new Set(cassette.map((row) => row.role))].sort(), ['planner', 'verifier']);
    const turns = S.readTurns(dir);
    assert.ok(turns.length > 0);
    // A withheld turn delivered NOTHING, so it has no `delivered_notes` scope to write (its repository is the session fallback — 'none' here). Every other turn does.
    const deliveredTurns = turns.filter((turn) => turn.original.turn_class !== S.freezeMod.WITHHELD_TURN_CLASS);
    assert.ok(deliveredTurns.length > 0, 'the run froze delivered turns too');
    for (const turn of deliveredTurns) { assert.ok(turn.labels.needed.gold, 'gold needed is never null');
      assert.equal(turn.scope.repository_id, 'syn-repo', 'the real scope is written');
      assert.equal(turn.scope.scope_source, 'delivered_notes');
    }
    for (const turn of turns) { for (const note of Object.values(turn.labels.notes)) {
        assert.equal(typeof note.judge, 'string', `${turn.turn_key}: judge label`);
        assert.equal(typeof note.cross, 'string', `${turn.turn_key}: cross label`);
      }
    }
    assert.equal(manifest.counts.scope_source.delivered_notes, deliveredTurns.length);
  });
  // ── The production turn gate is a stratification axis ──────────────────────────────────────────
  // The gate reads the PROMPT TEXT the reader returns, so the ledger above is left alone and `readTurn` is the seam: the machine literal is the one
  // `packages/ctm/tests/memory-turn-gate.test.js` proves classifies as `compaction` (hence `skipped`), and every other receipt keeps the human body.
  const gateReadFor = (isMachine) => async ({ receiptId }) => { const match = /^rcpt-syn-(\d+)$/.exec(receiptId);
    return match && isMachine(Number(match[1]))
      ? { prompt_text: 'Compacted', reply_text: '', next_prompt_text: '' }
      : readTurn({ receiptId });
  };
  const gateArgs = (dir, extra) => ['--out', dir, '--since-days', String(LEDGER_WINDOW_DAYS), '--target-turns', '40', ...extra];
  S.it('the gated stratum is capped at round(T*gatedShare) and the rest is gate-pass', async () => { const dir = path.join(root, 'gated');
    // Delivered ledger turns 30..319 are machine turns; the human head and the declined tail are not, so the quotas do not overlap and the arithmetic is checkable by hand.
    const read = gateReadFor((n) => n >= 30 && n < DELIVERED_N); const out = S.capture();
    const code = await S.freezeBin.main(gateArgs(dir, ['--gated-share', '0.25']), depsFor({ readTurn: read, output: out, err: S.capture() }));
    assert.equal(code, S.freezeMod.EXIT.tooFewTurns, '40 turns is below 2×MIN_SPLIT_N: written, then exit 2');
    const m = S.readManifest(dir);
    assert.equal(m.gated_share, 0.25, 'the run records its gate share');
    assert.equal(m.declined_share, S.freezeMod.DEFAULT_DECLINED_SHARE, 'beside the declined share');
    assert.equal(m.counts.gate_seen.skipped, DELIVERED_N - 30, 'the joined window really is mostly machine turns');
    assert.equal(m.counts.gate_seen.pass, 30 + DECLINED_N + 2, '30 human + the declined tail + the stale and withheld rows');
    assert.equal(m.counts.gate.skipped, Math.round(40 * 0.25), 'gated turns = round(T*gatedShare)');
    assert.equal(m.counts.gate.pass, m.counts.turns - m.counts.gate.skipped, 'the rest is gate-pass');
    assert.equal(m.counts.turns, 40, 'the target is met');
    assert.match(out.read(), /gate=pass:30,skipped:10/, 'the summary names the frozen gate split');
    for (const turn of S.readTurns(dir)) {
      assert.equal(turn.gate === 'pass' || turn.gate === 'skipped', true, `every frozen turn carries its gate`);
      assert.equal(turn.labels.needed.gold, 'yes', 'a gated turn is still labelled (it is M3 evidence)');
    }
  });
  S.it('a short gate-pass stratum is back-filled from gate-skipped turns', async () => { const dir = path.join(root, 'backfill');
    // Only the first three ledger turns are human, and the declined class is switched off, so the pass stratum holds 4 turns where the remainder wants 30.
    const read = gateReadFor((n) => n >= 3);
    const code = await S.freezeBin.main(gateArgs(dir, ['--gated-share', '0.25', '--declined-share', '0']),
      depsFor({ readTurn: read, output: S.capture(), err: S.capture() }));
    assert.equal(code, S.freezeMod.EXIT.tooFewTurns, 'still short of two splits');
    const m = S.readManifest(dir);
    assert.equal(m.counts.turns, 40, 'the target is still met');
    assert.equal(m.counts.gate.pass, 4, 'the whole short pass stratum (3 human + the stale-rubric turn)');
    assert.equal(m.counts.gate.skipped, 36, 'the remainder is back-filled from gate-skipped turns');
  });
  S.it('an out-of-range share is refused, for --gated-share and --declined-share alike', async () => {
    const refused = path.join(root, 'bad-share'); const errOut = S.capture();
    const code = await S.freezeBin.main(['--out', refused, '--gated-share', '2'], depsFor({ output: S.capture(), err: errOut }));
    assert.equal(code, S.freezeMod.EXIT.error, 'exit 1, never a silently clamped share');
    assert.match(errOut.read(), /--gated-share is not a fraction in \[0,1\]/);
    assert.equal(fs.existsSync(refused), false, 'a refused flag writes nothing');
    const errTwo = S.capture();
    assert.equal(await S.freezeBin.main(['--out', refused, '--declined-share', '2'], depsFor({ output: S.capture(), err: errTwo })), S.freezeMod.EXIT.error);
    assert.match(errTwo.read(), /--declined-share is not a fraction in \[0,1\]/);
  });
  // ── Turns are read LOCALLY (read-only ledger + transcript), never over HTTP ───────────────────────
  S.it('the local reader joins both clients out of the ledger and the transcript, and refuses the rest', async () => {
    const reader = S.freezeBin.createLocalTurnReader({ ledgerPath });
    try { const claude = await reader.getInjectionTurn({ receiptId: 'rcpt-local-claude' });
      assert.equal(claude.prompt_text, LOCAL_PROMPT, 'the claude row folds through the CLAUDE reader');
      assert.equal(claude.prompt_id, 'loc-prompt-claude'); assert.equal(claude.reply_text, 'local claude reply');
      assert.equal(claude.next_prompt_text, 'local next prompt', 'the next turn is the boundary');
      const codex = await reader.getInjectionTurn({ receiptId: 'rcpt-local-codex' });
      assert.equal(codex.prompt_text, 'first synthetic prompt', 'the codex row folds through the CODEX reader, keyed on turnId');
      assert.equal(codex.reply_text, 'first synthetic reply'); assert.equal(codex.next_prompt_text, 'second synthetic prompt');
      for (const [receiptId, error] of [['rcpt-local-norec', 'transcript_unavailable'], ['rcpt-local-gemini', 'unjoinable_client'], ['rcpt-nope', 'injection_not_found']]) {
        assert.deepEqual(await reader.getInjectionTurn({ receiptId }), { error }, `${receiptId} must refuse as ${error}`);
      }
    } finally { reader.close(); }
    reader.close(); // a second close is a no-op, never a throw
    // `fileMustExist`: an absent ledger is refused, never created — every handle here is READ-ONLY.
    const missing = path.join(root, 'absent', 'task-manager.db');
    const absent = S.freezeBin.createLocalTurnReader({ ledgerPath: missing });
    assert.deepEqual(await absent.getInjectionTurn({ receiptId: 'rcpt-local-claude' }), { error: 'ledger_unavailable' });
    assert.equal(fs.existsSync(missing), false, 'the reader never creates a database');
    absent.close();
  });
  S.it('main joins the turns through the local reader with NO readTurn dep and no HTTP', async () => {
    const dir = path.join(root, 'local-set'); const out = S.capture();
    const code = await S.freezeBin.main(['--out', dir, '--ledger', ledgerPath, '--since-days', String(LOCAL_WINDOW_DAYS), '--target-turns', '2'],
      depsFor({ readTurn: undefined, output: out, err: S.capture() }));
    assert.equal(code, S.freezeMod.EXIT.tooFewTurns, `2 turns is below 2×MIN_SPLIT_N: written, then exit 2: ${out.read()}`);
    const frozen = S.corpus.loadFrozen(dir, { split: 'all' });
    assert.equal(frozen.turns.some((turn) => turn.prompt === LOCAL_PROMPT), true, 'the claude turn text came from the transcript');
    assert.equal(frozen.turns.some((turn) => turn.prompt === 'first synthetic prompt'), true, 'the codex turn text came from the rollout');
    const m = S.readManifest(dir);
    assert.equal(m.counts.dropped_by_reason.unjoinable.includes('rcpt-local-norec'), true, 'a row with no transcript is REPORTED');
  });
  S.it('the bin carries no HTTP turn client at all', () => {
    // The HTTP client is gone from the BIN (a comment may still name what it replaced): no `require` of it.
    const src = fs.readFileSync(S.__require.resolve('../bin/memory-retrieval-freeze'), 'utf8');
    assert.equal(/require\([^)]*ctm-context-client/.test(src), false, 'the HTTP turn client is gone, not merely unreachable');
  });
  // ── The window cap keeps the NEWEST rows of EACH class, and the cut is never silent ───────────────
  // The turn reader for the WIN_ROWS receipts (the fixture `readTurn` knows nothing of them), and a runner
  // over WIN_LEDGER with a small cap (`ledgerLimit` is the seam the brief names).
  const winReadTurn = async ({ receiptId }) => (/^(win-|sh-)/.test(String(receiptId))
    ? { prompt_text: `${PROMPT_MARKER} window turn`, reply_text: '', next_prompt_text: '' } : readTurn({ receiptId }));
  const runWin = (dir, ledgerLimit, output = S.capture()) => S.freezeBin.main(
    ['--out', dir, '--ledger', WIN_LEDGER, '--since-days', String(LEDGER_WINDOW_DAYS), '--target-turns', '400'],
    depsFor({ ledgerLimit, readTurn: winReadTurn, output, err: S.capture() }));
  S.it('the cap keeps the NEWEST rows of EACH class, reports the window, and prints `ledger=` only when it cuts', async () => {
    const dir = path.join(root, 'cap'); const out = S.capture();
    assert.equal(await runWin(dir, WIN_LIMIT, out), S.freezeMod.EXIT.tooFewTurns, `a small set is written, then exit 2: ${out.read()}`);
    const counts = S.readManifest(dir).counts;
    assert.deepEqual(counts.ledger_window, { cap: WIN_LIMIT, delivered_read: 6, delivered_kept: 4, shadow_only_read: 2, shadow_only_kept: 2, oldest_kept_ms: FREEZE_MS - 4000 });
    const injected = S.readTurns(dir).flatMap((turn) => turn.original.injected_ids);
    for (const i of [2, 3, 4, 5]) assert.ok(injected.includes(`syn-freeze-note-${i}`), `the newest delivered row ${i} is kept`);
    for (const i of [0, 1]) assert.equal(injected.includes(`syn-freeze-note-${i}`), false, `the OLDEST delivered row ${i} is cut`);
    assert.equal(counts.turn_class.withheld, 2, 'both shadow-only rows survive the delivered cap and stratify as withheld');
    assert.match(out.read(), /ledger=kept:6,dropped:2/, 'the summary names the cut');
    // Under the cap nothing is dropped, so no `ledger=` field is printed.
    const under = path.join(root, 'under-cap'); const outUnder = S.capture();
    assert.equal(await runWin(under, 99, outUnder), S.freezeMod.EXIT.tooFewTurns);
    assert.deepEqual(S.readManifest(under).counts.ledger_window, { cap: 99, delivered_read: 6, delivered_kept: 6, shadow_only_read: 2, shadow_only_kept: 2, oldest_kept_ms: FREEZE_MS - 6000 });
    assert.equal(/ledger=/.test(outUnder.read()), false, 'nothing dropped → no ledger= field');
  });
});

// ── The replay carries the turn's NATIVE-memory identity, and the frozen corpus keeps native rows raw. Production recall mostly delivers native `memory-file` rows,
// admitted as STAMPED replicas by `knowledge-search.js#buildScopeFilterSql` branch 3 (`native_proof.memory_repository_id`
// = the caller's `memory_repository_id`, re-proved with NO file read at `agent-memory-native.js#validateStampedRow`). The replay's scope answer (`runner.js#scopeRowFor`) carried no
// such id, so the branch never fired; and the corpus rebuilt native rows through the write door, which refuses a note with no `agent_memory.scope` — so a native row could not be held at all.
// The delivered native rows in this corpus all have a LOCAL origin, and branch 3's local-caller form needs a KNOWN-FOREIGN row — so the id alone admits none of them.
// The replay therefore asks as a REMOTE caller (`runner.js#REPLAY_CALLER`), for whom the origin term is omitted and the row's own stamp is its whole eligibility.
S.describe('replay identity + raw native corpus rows', () => { const FREEZE_MS = Date.parse('2026-11-27T00:00:00Z');
  const MRID = 'mrid-synthetic'; const OTHER_MRID = 'mrid-other'; const GLOBAL_ID = 'syn-agent-global';
  const NATIVE_ID = 'syn-native-stamped'; const OTHER_ID = 'syn-native-other-repo'; const UNSTAMPED_ID = 'syn-native-unstamped';
  const NATIVE_BODY = 'Zebra stripes are recorded in the release lane.';
  const GLOBAL_BODY = 'Always rebase before merging across all projects.';
  // The RAW row shapes: native `memory-file` rows whose proof id alone makes them stamped replicas,
  // and a global agent note. A native row's metadata_json is the row's OWN authority, never re-written.
  const metaFor = (repositoryId) => JSON.stringify({ source: 'claude-memory', source_project: 'syn-ns',
    source_id: 'syn-ns/stamped.md', type: 'project', name: 'stamped', source_summary: NATIVE_BODY, body: NATIVE_BODY,
    source_revision: 'syn-rev', ...(repositoryId ? { native_proof: { memory_repository_id: repositoryId, revision: 'syn-rev' } } : {}) });
  const rawRow = (id, repositoryId) => ({ id, category: 'work', subject: 'Owner', predicate: 'recall', object: NATIVE_BODY,
    confidence: 0.5, first_seen: '2026-05-01T00:00:00Z', last_confirmed: '2026-05-01T00:00:00Z', status: 'active',
    extraction_method: 'memory-file', metadata_json: metaFor(repositoryId), source_memory_ids: '[]', created_at_ms: BASE_MS - 86400000 });
  // All three carry the same searchable body, so a result's ABSENCE is scope and never text.
  const nativeRow = rawRow(NATIVE_ID, MRID); const otherRow = rawRow(OTHER_ID, OTHER_MRID); const unstampedRow = rawRow(UNSTAMPED_ID, null);
  const globalRow = { id: GLOBAL_ID, category: 'work', subject: 'Owner', predicate: 'rebase', object: GLOBAL_BODY,
    confidence: 0.5, first_seen: '2026-05-01T00:00:00Z', last_confirmed: '2026-05-01T00:00:00Z', status: 'active',
    extraction_method: 'agent-memory', source_memory_ids: '[]', created_at_ms: BASE_MS - 86400000,
    metadata_json: JSON.stringify({ agent_memory: { key: 'rebase', type: 'preference', summary: GLOBAL_BODY, body: GLOBAL_BODY, scope: { kind: 'global', id: 'owner' }, policy_version: 3 } }) };
  const turnFor = (over = {}) => ({ turn_key: 'syn-mrid-t', session_key: 'syn-mrid-s', ts_ms: BASE_MS + 10,
    prompt: 'which stripes are in the lane?', client: 'claude', context_tail: null, prior_substantive_prompt: null, delivered_before: [], job_kind: null,
    scope: { repository_id: null, session_id: 'syn-mrid-s', memory_repository_id: MRID }, ...over });
  const planSeam = async () => ({ content: JSON.stringify({ need_memory: true, queries: ['zebra stripes'] }) });
  // The raw row keeps its text in `metadata_json`; the card shows the planted row's own body text.
  const verifySeam = async (args) => S.positionalAnswer(args.messages[0].content, [{ id: NATIVE_ID, summary: NATIVE_BODY }], [{ id: NATIVE_ID, relevance: 'relevant' }]);
  // The direct `searchKnowledge` scope matrix: one row shape, one axis changed per call.
  const searchIds = async (over) => (await brain.searchKnowledge({ query: 'zebra stripes', limit: 5, embedding: false, memoryScope: { session_id: 'syn-mrid-s',
    repository_id: null, memory_repository_id: MRID, remote_caller: true, native_memory: null, ...over } })).map((row) => row.id);
  let brain = null;
  S.before(async () => { brain = await S.corpus.buildTempBrain(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-replay-identity-')), { notes: [nativeRow, otherRow, unstampedRow, globalRow], verdicts: [] }); });
  S.after(() => S.closeBrain(brain));
  S.it('the replay admits a LOCAL-origin stamped native row as a remote caller carrying the turn memory_repository_id', async () => {
    let observed = null; const original = S.agentMemoryTools.executeRecall;
    S.agentMemoryTools.executeRecall = async (deps, args, ctx) => { const r = await original(deps, args, ctx); observed = r.observation; return r; };
    try {
      // No forcing: the raw insert's row is THIS brain's own, exactly as production's are.
      const clock = brain.getDb().prepare("SELECT origin_instance_id FROM brain_row_clock WHERE table_name = 'knowledge' AND row_id = ?").get(NATIVE_ID);
      const local = brain.getDb().prepare('SELECT instance_id FROM brain_local_identity WHERE id = 1').get();
      assert.equal(clock.origin_instance_id, local.instance_id, 'the stamped row is LOCAL-origin, never forced foreign');
      const withId = await S.runner.replayTurn(turnFor(), { brain, planComplete: planSeam, verifyComplete: verifySeam });
      assert.equal(withId.gated, 'recalled'); assert.ok(observed.scanned >= 1, `the stamped row must be scanned: ${JSON.stringify(observed)}`);
      assert.ok(withId.injected_ids.includes(NATIVE_ID), `candidates: ${JSON.stringify(withId.injected_ids)}`);
      assert.equal(withId.injected_ids.includes(OTHER_ID), false, 'a different portable proof id is not admitted');
      assert.equal(withId.injected_ids.includes(UNSTAMPED_ID), false, 'an unstamped native row is not admitted');
      // The SAME turn with no portable id (the earlier scope shape): branch 3 never fires, nothing is scanned.
      const without = await S.runner.replayTurn(turnFor({ scope: { repository_id: null, session_id: 'syn-mrid-s' } }), { brain, planComplete: planSeam, verifyComplete: verifySeam });
      assert.equal(observed.scanned, 0, 'no portable id → the stamped branch never fires');
      assert.equal(without.injected_ids.includes(NATIVE_ID), false);
    } finally { S.agentMemoryTools.executeRecall = original; }
  });
  S.it('corpus keeps a native row RAW (byte-identical metadata) and a global agent note global', async () => {
    assert.equal(brain.getKnowledge(NATIVE_ID).metadata_json, metaFor(MRID), 'byte-identical, never re-written by the door');
    assert.equal(brain.getKnowledge(NATIVE_ID).extraction_method, 'memory-file');
    assert.deepEqual(JSON.parse(brain.getKnowledge(GLOBAL_ID).metadata_json).agent_memory.scope, { kind: 'global', id: 'owner' },
      'an agent note keeps its real scope kind/id, never flattened to repository');
    assert.deepEqual(await searchIds({}), [NATIVE_ID], 'the raw stamped row, and only it, is admitted for its remote caller');
    assert.equal((await searchIds({})).includes(UNSTAMPED_ID), false, 'an unstamped local native row is unreachable (documented limitation)');
    // The one axis that admits a row is the caller's MATCHING portable id: a caller naming another proof id gets that row and not this one,
    // a LOCAL caller gets neither (its own files make the row branch 2's, unproved — the measured production shape the replay must not inherit), and no id admits nothing.
    for (const [why, over, want] of [['a caller with another proof id', { memory_repository_id: OTHER_MRID }, [OTHER_ID]],
      ['a local caller', { remote_caller: false }, []], ['no portable id', { memory_repository_id: null }, []]])
      assert.deepEqual(await searchIds(over), want, `${why} → admitted ${JSON.stringify(want)}`);
  });
  S.it("freeze derives each session's portable id from its delivered native rows", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-replay-identity-freeze-'));
    const ledgerPath = path.join(dir, 'ctm-ledger', 'task-manager.db'); fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const brainDir = path.join(dir, 'brain'); fs.mkdirSync(brainDir, { recursive: true });
    const setDir = path.join(dir, 'set');
    // Session A → ONE delivered proof id; session B → TWO (ambiguous); session C → none (a canonical note).
    const rows = [['rcpt-mrid-a', 'sess-mrid-a', ['syn-mrid-a']], ['rcpt-mrid-b', 'sess-mrid-b', ['syn-mrid-b1', 'syn-mrid-b2']], ['rcpt-mrid-c', 'sess-mrid-c', ['syn-mrid-c']]];
    const db = new (require('better-sqlite3'))(ledgerPath);
    try { db.exec(LEDGER_DDL); const insert = db.prepare(LEDGER_INSERT);
      for (const [receipt, session, notes] of rows) insert.run({ receipt_id: receipt, session_id: session, prompt_id: `p-${receipt}`,
        client: 'claude', arm: 'inject', outcome: 'delivered', note_ids_json: JSON.stringify(notes), at_ms: FREEZE_MS - 60000, plan_outcome: 'planned' });
    } finally { db.close(); }
    const fBrain = await S.corpus.buildTempBrain(brainDir, { notes: [
      { ...nativeRow, id: 'syn-mrid-a', metadata_json: metaFor('mrid-a') }, { ...nativeRow, id: 'syn-mrid-b1', metadata_json: metaFor('mrid-b1') },
      { ...nativeRow, id: 'syn-mrid-b2', metadata_json: metaFor('mrid-b2') },
      { id: 'syn-mrid-c', key: 'mrid-c', type: 'fact', scope_kind: 'repository', repository_id: 'syn-repo',
        created_at_ms: FREEZE_MS - 86400000, summary: 'canonical c', body: 'canonical c' }], verdicts: [] });
    const out = S.capture();
    try {
      const code = await S.freezeBin.main(['--out', setDir, '--ledger', ledgerPath, '--since-days', '3650', '--target-turns', '10', '--declined-share', '0'],
        { brain: fBrain, Database: require('better-sqlite3'), ledgerPath, planComplete: planSeam, verifyComplete: S.withholdAllStub,
          judgeComplete: psearchStub.judgeStub(() => 'relevant'), crossComplete: psearchStub.judgeStub(() => 'relevant'), judgeModel: 'm-judge', crossModel: 'm-cross',
          codeSha: 'sha-freeze', now: () => FREEZE_MS, output: out, err: S.capture(),
          readTurn: async ({ receiptId }) => (rows.some(([receipt]) => receipt === receiptId)
            ? { prompt_text: `recall for ${receiptId}`, reply_text: '', next_prompt_text: '' } : { error: 'turn_not_found' }) });
      assert.equal(code, S.freezeMod.EXIT.tooFewTurns, `a small set is written, then exit 2: ${out.read()}`);
      const turns = S.readTurns(setDir); const bySession = (session) => turns.find((turn) => turn.session_key === session);
      assert.deepEqual([bySession('sess-mrid-a').scope.memory_repository_id, bySession('sess-mrid-a').scope.memory_repository_source], ['mrid-a', 'session_native_proof']);
      assert.deepEqual([bySession('sess-mrid-b').scope.memory_repository_id, bySession('sess-mrid-b').scope.memory_repository_source], [null, 'ambiguous']);
      assert.deepEqual([bySession('sess-mrid-c').scope.memory_repository_id, bySession('sess-mrid-c').scope.memory_repository_source], [null, 'none']);
      assert.deepEqual(S.readManifest(setDir).counts.memory_repository_source, { session_native_proof: 1, ambiguous: 1, none: 1 });
      assert.match(out.read(), /mrid=1\/1\/1/, 'the summary names the identity split');
      assert.equal(S.freezeMod.MEMORY_REPOSITORY_SOURCES.proof, 'session_native_proof');
    } finally { S.closeBrain(fBrain); }
  });
});

// ── A native row's supersession is replayed at ITS OWN time, never leaked into
// earlier turns, and never as a raw `superseded_by` insert that trips `knowledge.superseded_by REFERENCES
// knowledge(id)`. The measured production shape: the successor S is CREATED at the instant R's `valid_to`
// fires. ─────────────────────────────────────────────────────────────────────────────────────────────
S.describe("the temp brain replays a native row's supersession at its own valid_to", () => {
  const T0 = Date.parse('2026-05-01T00:00:00Z'); const T1 = T0 + 3600000; const T2 = T0 + 7200000; const T3 = T2 + 3600000;
  const MRID = 'mrid-supersede'; const BODY = 'Zulu quay protocol lives in the release ledger.';
  const iso = (ms) => new Date(ms).toISOString(); const metaFor = (id) => JSON.stringify({ source: 'claude-memory', source_project: 'syn-sup',
    source_id: `syn-sup/${id}.md`, type: 'project', name: id, source_summary: BODY, body: BODY, source_revision: 'rev-sup',
    native_proof: { memory_repository_id: MRID, revision: 'rev-sup' } });
  const raw = (id, over = {}) => ({ id, category: 'work', subject: 'Owner', predicate: 'protocol', object: BODY, confidence: 0.5,
    first_seen: iso(T0), last_confirmed: iso(T0), status: 'active', extraction_method: 'memory-file',
    metadata_json: metaFor(id), source_memory_ids: '[]', created_at_ms: T0, ...over });
  const R = 'syn-sup-r'; const SUCC = 'syn-sup-s'; const Q = 'syn-sup-q';
  const ROWS = [raw(R, { status: 'superseded', superseded_by: SUCC, valid_to: iso(T2) }),
    raw(SUCC, { created_at_ms: T2, first_seen: iso(T2), last_confirmed: iso(T2) }),
    // Q's successor is not in the corpus at all: a raw as-of-freeze insert would violate the FK.
    raw(Q, { status: 'superseded', superseded_by: 'syn-sup-absent', valid_to: iso(T2) })];
  const fresh = () => S.corpus.buildTempBrain(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-replay-supersede-')), {});
  /** The caller-scoped search the replay's recall uses: a remote caller naming the row's portable proof id. */
  const admitted = async (brain) => (await brain.searchKnowledge({ query: 'zulu quay protocol', limit: 5, embedding: false,
    memoryScope: { session_id: 'syn-sup-sess', repository_id: null, memory_repository_id: MRID, remote_caller: true, native_memory: null } })).map((row) => row.id);
  const advance = (brain, ts) => S.corpus.advanceTo(brain, ts, { notes: ROWS, verdicts: [] });
  S.it('advanceTo(t1) keeps R active and recallable; advanceTo(t3) replays R→S exactly once and hides it', async () => { const brain = await fresh();
    try { await advance(brain, T1);
      assert.equal(brain.getKnowledge(R).status, 'active', 'as of creation: the freeze-time transition is NOT in the row yet');
      // BOTH native rows are still active as of t1 (each is superseded at T2): the freeze-time transition is not in the row yet.
      assert.deepEqual((await admitted(brain)).sort(), [R, Q].sort(), 'the active native rows are recallable through the replay');
      await advance(brain, T3);
      const row = brain.getKnowledge(R);
      assert.equal(row.status, 'superseded'); assert.equal(row.superseded_by, SUCC); assert.equal(row.valid_to, iso(T2));
      assert.equal((await admitted(brain)).includes(R), false, 'a superseded row is no longer admitted');
      await advance(brain, T3 + 3600000);
      assert.equal(brain.getKnowledge(R).superseded_by, SUCC, 'the transition is replayed ONCE');
    } finally { S.closeBrain(brain); }
  });
  S.it('a missing successor inserts without a foreign-key error, ends superseded with superseded_by NULL', async () => { const brain = await fresh();
    try { await advance(brain, T1);
      assert.equal(brain.getKnowledge(Q).status, 'active'); assert.equal(brain.getKnowledge(Q).superseded_by, null);
      assert.equal(brain.getKnowledge(Q).metadata_json, metaFor(Q), 'byte-identical, never re-written');
      await advance(brain, T3);
      assert.equal(brain.getKnowledge(Q).status, 'superseded'); assert.equal(brain.getKnowledge(Q).superseded_by, null, 'no successor → NULL');
      assert.equal(brain.getKnowledge(Q).metadata_json, metaFor(Q), 'byte-identical after the replay too');
    } finally { S.closeBrain(brain); }
  });
  S.it("buildTempBrain inserts as-of-creation then applies the transition, leaving every other column byte-identical", async () => {
    const brain = await S.corpus.buildTempBrain(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-replay-supersede-')), { notes: ROWS });
    try { assert.equal(brain.getKnowledge(R).status, 'superseded'); assert.equal(brain.getKnowledge(R).superseded_by, SUCC);
      for (const key of ['id', 'category', 'subject', 'predicate', 'object', 'confidence', 'first_seen', 'last_confirmed', 'extraction_method', 'metadata_json'])
        assert.deepEqual(brain.getKnowledge(R)[key], ROWS[0][key], `${key} is untouched`);
    } finally { S.closeBrain(brain); }
  });
  // ── The replayable transition is a STATUS, not a supersession. A `retracted` row (the owner stood it
  // down) replays at its own `valid_to` too, and a transitional row with NO parseable `valid_to` keeps its STORED
  // status: an unknowable as-of state is production's last known decision, never an invented instant and never
  // `active`. A `retracted` row may carry no `valid_to`; before this change such a row was
  // correctly never recallable — forcing it `active` would have made a stood-down row injectable in every turn.
  const RET = 'syn-sup-retracted'; const RETQ = 'syn-sup-retracted-undated';
  const RETRACTED = [raw(RET, { status: 'retracted', valid_to: iso(T2) }), raw(RETQ, { status: 'retracted' })];
  const advanceRet = (brain, ts) => S.corpus.advanceTo(brain, ts, { notes: RETRACTED, verdicts: [] });
  S.it('a retracted row is active before its valid_to and retracted after; an undated retracted row is never admitted', async () => {
    const brain = await fresh();
    try {
      await advanceRet(brain, T1);
      assert.equal(brain.getKnowledge(RET).status, 'active', 'as of creation: the retraction is not in the row yet');
      assert.deepEqual(await admitted(brain), [RET], 'the dated retraction is still current at t1'); assert.equal((await admitted(brain)).includes(RETQ), false, 'an undated retraction is never admitted');
      assert.equal(brain.getKnowledge(RETQ).status, 'retracted', 'no valid_to: the stored status, never forced active');
      assert.equal(brain.getKnowledge(RETQ).metadata_json, metaFor(RETQ), 'byte-identical, never re-written');
      await advanceRet(brain, T3);
      assert.equal(brain.getKnowledge(RET).status, 'retracted'); assert.equal(brain.getKnowledge(RET).superseded_by, null);
      assert.equal(brain.getKnowledge(RET).valid_to, iso(T2), 'the retraction keeps its own instant');
      assert.deepEqual(await admitted(brain), [], 'the dated row is stood down; the undated one never was admitted');
      await advanceRet(brain, T3 + 3600000);
      assert.equal(brain.getKnowledge(RET).status, 'retracted', 'the transition is replayed ONCE');
    } finally { S.closeBrain(brain); }
  });
  // ── perf: `advanceTo` memoises its row derivations on the ARRAY IDENTITY and keeps a per-database
  // insert watermark, so each row is existence-checked and inserted exactly once per brain instead of once
  // per call. This pins the observable state that optimisation must not change: repeating a call, or going
  // BACKWARDS to an earlier ts, reaches nothing new; and the watermark is per-DATABASE, so a second brain
  // over the very same array still receives the whole corpus.
  S.it('advanceTo is idempotent and per-brain: a repeat or a backwards ts reaches nothing new, and a second brain over the same rows still gets the whole corpus', async () => {
    const first = await fresh();
    try {
      await advance(first, T3); // the whole corpus in one call
      assert.equal(first.getKnowledge(R).status, 'superseded');
      assert.equal(first.getKnowledge(SUCC).status, 'active');
      await advance(first, T3); // the same ts again: no second insert, no second transition
      assert.equal(first.getKnowledge(R).status, 'superseded');
      assert.equal(first.getKnowledge(R).superseded_by, SUCC, 'the transition is not replayed twice');
      assert.deepEqual((await admitted(first)).sort(), [SUCC], 'R and Q are superseded by T3; only S is admitted');
      await advance(first, T1); // BACKWARDS, past S's own created_at_ms
      assert.equal(first.getKnowledge(SUCC).status, 'active', 'a backwards ts never removes an inserted row');
      assert.equal(first.getKnowledge(R).status, 'superseded', 'and never un-transitions one either');
      assert.deepEqual((await admitted(first)).sort(), [SUCC], 'the visible set is unchanged by the backwards call');
    } finally { S.closeBrain(first); }
    const second = await fresh(); // the SAME ROWS array, a DIFFERENT database
    try {
      await advance(second, T1);
      assert.equal(second.getKnowledge(Q).status, 'active', 'a second brain is not starved by the first one progress');
      assert.equal(second.getKnowledge(SUCC), null, 'S is created at T2 and is not inserted at T1');
      await advance(second, T3);
      assert.equal(second.getKnowledge(R).status, 'superseded', 'the second brain reaches the transition on its own');
      assert.equal(second.getKnowledge(Q).superseded_by, null, 'no successor → NULL, on the second brain too');
    } finally { S.closeBrain(second); }
  });
});

// ── A FROZEN agent note is inserted RAW, never re-derived through the write door. A real set
// may hold `agent-memory` rows of several kinds, and the door refused them all (`invalid_applies_to`): `_insertNote`
// rebuilt each note as `{key,type,summary,body,scope}`, while a
// writing rule needs its `applies_to.surface`, its `origin` and — for a `summarized` rule — the summarizing job's trusted
// writer context, which an offline replay cannot honestly impersonate. Admission and ranking read the `knowledge` row and
// its `metadata_json` alone (`knowledge-search.js#buildScopeFilterSql` branch 1, `buildFilters`, the FTS index over
// subject/predicate/object), so the stored row IS the fact and goes in byte-identical.
S.describe('a frozen agent note inserts RAW with the metadata recall reads', () => {
  const KEY = 'writing/chat/measure/zulu'; const BODY = 'Zulu quay protocol governs the release ledger.';
  const META = JSON.stringify({ agent_memory: { key: KEY, type: 'writing', summary: BODY, body: BODY, why: null, how_to_apply: null,
    scope: { kind: 'global', id: 'owner' }, scope_verified: true, policy_version: 3, applies_to: { surface: 'chat' }, origin: 'summarized',
    basis: { kind: 'wording', support: { value: 0.8, decided: 20 } }, revision: 'rev-writing', evidence: [] } });
  const ROW = { id: 'syn-agent-writing', category: 'preference', subject: 'owner', predicate: KEY, object: BODY, confidence: 0.5,
    first_seen: '2026-05-01T00:00:00Z', last_confirmed: '2026-05-01T00:00:00Z', status: 'active', extraction_method: 'agent-memory',
    metadata_json: META, source_memory_ids: '[]', created_at_ms: BASE_MS - 86400000 };
  // The replay's own remote-caller identity (runner.js#REPLAY_CALLER). The surface is left UNNAMED: the automatic surface
  // drops `writing/%` by design (the owner-voice pack delivers those), so the recall here is the direct door's.
  const IDENTITY = { session_id: 'syn-writing-s', repository_id: null, memory_repository_id: null, remote_caller: true, native_memory: null, allow_global: true };
  S.it('keeps the row byte-identical and recalls it with its applies_to, origin and basis intact', async () => {
    const brain = await S.corpus.buildTempBrain(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-replay-agent-note-')), { notes: [ROW] });
    try {
      await S.corpus.advanceTo(brain, BASE_MS, { notes: [ROW], verdicts: [] });
      const stored = brain.getKnowledge(ROW.id);
      assert.equal(stored.metadata_json, META, 'byte-identical: the door drops applies_to/origin/basis');
      assert.equal(stored.extraction_method, 'agent-memory'); assert.equal(stored.status, 'active');
      const recalled = await require('../../../brain/agent-memory-recall').recallAgentMemory({ query: 'zulu quay protocol', limit: 5, identity: IDENTITY });
      const note = recalled.notes.find((n) => n.id === ROW.id);
      assert.ok(note, `the raw row is recalled: ${JSON.stringify(recalled.diagnostics)}`);
      assert.equal(note.writing_rule, true); assert.deepEqual(note.applies_to, { surface: 'chat' });
      assert.equal(note.origin, 'summarized'); assert.deepEqual(note.basis, { kind: 'wording', support: { value: 0.8, decided: 20 } });
      const auto = await brain.searchKnowledge({ query: 'zulu quay protocol', limit: 5, embedding: false, memoryScope: { ...IDENTITY, surface: 'automatic' } });
      assert.deepEqual(auto.map((r) => r.id), [], 'a writing rule never takes an automatic-surface slot');
    } finally { S.closeBrain(brain); }
  });
});

// ── The replay eval CLI ────────────────────────────────────────────────────────────────────────────
//
// SYNTHETIC and hermetic: a made-up CTM ledger, note pool and prompts, one temp brain through `corpus.buildTempBrain`. No live DB, no port, no provider — the planner / verifier / judge seams are
// pure functions of their card. The bootstrap width is squeezed to `B_SMALL` through the exported `deps.B` seam; production keeps `BOOTSTRAP_B = 10000`.
//
// The fixture is DIGIT-FREE on the NOTE side on purpose: the knowledge search is substring-based, so a prompt carrying a bare `item 7` would lexically match a note whose key also carried `7` and
// the planner-off arm would look falsely healthy. Note ids, keys and text are letters only, so an arm that skips the planner finds NOTHING — that is the planner-off proof, and why a numeric
// fixture can pass by accident.

S.evalBin = require('../../../bin/memory-retrieval-eval'); S.evalMod = require('../../../eval/memory-replay/evaluate');