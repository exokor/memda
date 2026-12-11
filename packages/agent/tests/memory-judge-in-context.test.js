'use strict';

// The judge's IN-CONTEXT CREDIT — the notes the agent already had in its current
// uncompacted context, computed by CTM (recorded facts only) and handed to the turn reader as
// `in_context_ids`. The judge labels them on their OWN arm-blind card and writes them with
// `pool_source = 'in_context'` on the turn's FIRST receipt.
//
// Pure unit file: `buildTurnVerdict` is driven with an IN-MEMORY fake brain (a `getKnowledge` map), a
// fake CTM turn client and a fake model seam — NO database, no cloneDb, no temp dir — so it stays in the
// unit tier (a bare `require('../brain')` would be classified integration). Every id here is invented.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const judge = require('../memory/memory-judge');

const SESSION = 'sess-judge';
const PROMPT = 'prompt-judge';
const OLD_MS = Date.parse('2026-11-25T00:00:00Z');

// Invented note ids: `shown*` are on a receipt's ledger card, `ctx*` are the in-context credits.
const SHOWN_1 = 'knowledge:shown-1';
const SHOWN_2 = 'knowledge:shown-2';
const CTX_1 = 'knowledge:ctx-1';
const CTX_2 = 'knowledge:ctx-2';
const CTX_MISSING = 'knowledge:ctx-missing';

/** An in-memory fake brain: a `getKnowledge(id)` map, and a `getDb()` whose one read answers "no prior". */
function fakeBrain(notes) {
  return {
    getKnowledge: (id) => notes.get(String(id)) || null,
    // `turnLabelsOf` runs one SELECT for a prior rubric-3 label row; `undefined` = none, so the turn is
    // judged fresh (never a throw).
    getDb: () => ({ prepare: () => ({ get: () => undefined }) }),
  };
}

/** One ledger row, the shape `listInjections` returns (turns are grouped on session+prompt). */
function ledgerRow(receiptId, { noteIds = [], arm = 'inject', atMs = OLD_MS } = {}) {
  return {
    receipt_id: receiptId, session_id: SESSION, prompt_id: PROMPT, client: 'claude',
    arm, outcome: arm === 'shadow' ? 'selected' : 'delivered', job_kind: 'recall',
    note_ids: noteIds, ranks: noteIds.map((_, index) => index + 1), scores: noteIds.map(() => 0.5), at_ms: atMs,
  };
}

/** A CTM turn client: every receipt answers the same turn body (the split-page fixtures do not matter). */
function ctmClient(turnBody) {
  return { getInjectionTurn: async () => turnBody };
}

function turnBody({ inContextIds, inContextError } = {}) {
  const body = {
    receipt_id: 'rcpt-judge',
    prompt_text: 'What time is the deploy window?',
    reply_text: 'The deploy window is Tuesday 09:00 UTC.',
    next_prompt_text: '',
  };
  if (inContextIds !== undefined) body.in_context_ids = inContextIds;
  if (inContextError !== undefined) body.in_context_error = inContextError;
  return body;
}

/** The note ids a rendered card shows, in order (`- id=<id>` lines). */
function cardIds(card) {
  return [...String(card).matchAll(/^- id=(.+)$/gm)].map((match) => match[1]);
}

/**
 * A model seam that answers the NEED card with `{"needed":...}` and any NOTES card with one label per
 * shown id. `onCredit(ids)` may intercept the credit card (the call whose id set is a subset of the
 * in-context ids) to fail it; when it returns a string that string is used verbatim.
 */
function modelSeam({ notesFor = () => ({ relevance: 'relevant', usage: 'used' }), onCredit = null } = {}) {
  const calls = [];
  const askModel = async (messages, opts = {}) => {
    const content = String(messages[0].content);
    const isNeed = opts.system === judge.NEED_RUBRIC;
    calls.push({ system: opts.system, isNeed, ids: isNeed ? [] : cardIds(content), content });
    if (isNeed) return JSON.stringify({ needed: 'yes' });
    const ids = cardIds(content);
    if (onCredit && !ids.some((id) => id === SHOWN_1 || id === SHOWN_2)) {
      const intercepted = onCredit(ids);
      if (typeof intercepted === 'string') return intercepted;
    }
    return JSON.stringify({ needed: 'yes', notes: ids.map((id) => ({ id, ...notesFor(id) })) });
  };
  return { askModel, calls };
}

async function judgeTurn({ rows, turn, seam, notes = new Map(), skipped = judge.emptySkips() }) {
  const out = await judge.buildTurnVerdict({
    turnRows: rows,
    brain: fakeBrain(notes),
    ctmClient: ctmClient(turn),
    askModel: seam.askModel,
    judgeModel: 'test-model',
    judgedAt: '2026-11-27T00:00:00.000Z',
    skipped,
  });
  return { out, skipped };
}

const noteRow = (id) => [id, { id, subject: 'deploy window', predicate: 'is', object: 'Tuesday 09:00 UTC' }];

describe('the in-context credit is written on the turn\'s first receipt', () => {
  it('writes one pool_source=in_context row per credit note, with the card labels and no rank/score', async () => {
    const notes = new Map([noteRow(SHOWN_1), noteRow(SHOWN_2), noteRow(CTX_1), noteRow(CTX_2)]);
    const seam = modelSeam();
    const rows = [
      ledgerRow('rcpt-r1', { noteIds: [SHOWN_1] }),
      ledgerRow('rcpt-r2', { noteIds: [SHOWN_2] }),
    ];
    const { out, skipped } = await judgeTurn({
      rows, turn: turnBody({ inContextIds: [CTX_1, CTX_2] }), seam, notes,
    });

    assert.ok(Array.isArray(out), 'the turn is written');
    const credit = out.filter((row) => row.pool_source === 'in_context');
    assert.deepEqual(credit.map((row) => row.note_id).sort(), [CTX_1, CTX_2].sort());
    for (const row of credit) {
      assert.equal(row.receipt_id, 'rcpt-r1', 'credit rows land on the turn\'s FIRST receipt');
      assert.equal(row.arm, 'inject', 'arm is the first receipt\'s arm');
      assert.equal(row.relevance, 'relevant');
      assert.equal(row.usage, 'used');
      assert.equal(row.needed, null);
      assert.equal(row.needed_first, null);
      assert.equal(row.rank, null);
      assert.equal(row.score, null);
      assert.equal(row.rubric_version, judge.RUBRIC_VERSION, 'the rubric is the current one (4)');
    }
    // The ledger note rows keep their own pool_source.
    const ledger = out.filter((row) => row.note_id && row.pool_source !== 'in_context');
    assert.deepEqual(ledger.map((row) => row.pool_source), ['ledger', 'ledger']);
    assert.equal(skipped.in_context_error, 0);
  });

  it('makes exactly ONE extra card call, with the credit ids and no rank/score/spacing on the card', async () => {
    const notes = new Map([noteRow(SHOWN_1), noteRow(CTX_1)]);
    const seam = modelSeam();
    const rows = [ledgerRow('rcpt-r1', { noteIds: [SHOWN_1] })];
    await judgeTurn({ rows, turn: turnBody({ inContextIds: [CTX_1] }), seam, notes });

    const creditCards = seam.calls.filter((call) => !call.isNeed && call.ids.includes(CTX_1));
    assert.equal(creditCards.length, 1, 'one credit card call');
    assert.deepEqual(creditCards[0].ids, [CTX_1]);
    // Arm-blind card: id + text only, never rank= or score=.
    assert.equal(/- id=/.test(creditCards[0].content), true);
    assert.equal(creditCards[0].content.includes('rank='), false);
    assert.equal(creditCards[0].content.includes('score='), false);
  });
});

describe('credit ids already shown this turn are dropped', () => {
  it('drops an id on ANY of the turn\'s receipts and keeps the rest', async () => {
    const notes = new Map([noteRow(SHOWN_1), noteRow(SHOWN_2), noteRow(CTX_1)]);
    const seam = modelSeam();
    const rows = [
      ledgerRow('rcpt-r1', { noteIds: [SHOWN_1] }),
      ledgerRow('rcpt-r2', { noteIds: [SHOWN_2] }),
    ];
    const { out } = await judgeTurn({
      rows, turn: turnBody({ inContextIds: [SHOWN_2, CTX_1] }), seam, notes,
    });
    const credit = out.filter((row) => row.pool_source === 'in_context');
    assert.deepEqual(credit.map((row) => row.note_id), [CTX_1], 'the shown id is not credited');
    const creditCard = seam.calls.find((call) => !call.isNeed && call.ids.includes(CTX_1));
    assert.deepEqual(creditCard.ids, [CTX_1], 'the shown id never reaches the credit card');
  });

  it('caps the credit set at POOL_DEPTH (10)', async () => {
    const ids = Array.from({ length: 12 }, (_, index) => `knowledge:cap-${String(index).padStart(2, '0')}`);
    const notes = new Map([noteRow(SHOWN_1), ...ids.map(noteRow)]);
    const seam = modelSeam();
    const rows = [ledgerRow('rcpt-r1', { noteIds: [SHOWN_1] })];
    const { out } = await judgeTurn({ rows, turn: turnBody({ inContextIds: ids }), seam, notes });
    const credit = out.filter((row) => row.pool_source === 'in_context');
    assert.equal(credit.length, judge.POOL_DEPTH, 'the credit set is capped at POOL_DEPTH');
  });
});

describe('a failed credit call writes NO credit rows and never discards the turn', () => {
  it('keeps the ledger and need rows when the credit CALL throws', async () => {
    const notes = new Map([noteRow(SHOWN_1), noteRow(CTX_1)]);
    const seam = modelSeam({ onCredit: () => { throw new Error('provider_down'); } });
    const rows = [ledgerRow('rcpt-r1', { noteIds: [SHOWN_1] })];
    const { out, skipped } = await judgeTurn({ rows, turn: turnBody({ inContextIds: [CTX_1] }), seam, notes });

    assert.ok(Array.isArray(out), 'the turn is still written');
    assert.equal(out.some((row) => row.pool_source === 'in_context'), false, 'no credit rows');
    // The turn's own ledger + need rows survive.
    assert.equal(out.find((row) => row.note_id === '' && row.receipt_id === 'rcpt-r1').needed, 'yes');
    assert.equal(out.find((row) => row.note_id === SHOWN_1).relevance, 'relevant');
    assert.equal(skipped.in_context_error, 1, 'the failure is counted');
    assert.equal(skipped.parse_error, 0, 'existing counters are unchanged');
    assert.equal(skipped.notes_unavailable, 0);
    assert.equal(skipped.turn_unavailable, 0);
  });

  it('keeps the turn when the credit ANSWER does not parse', async () => {
    const notes = new Map([noteRow(SHOWN_1), noteRow(CTX_1)]);
    const seam = modelSeam({ onCredit: () => 'not json at all' });
    const rows = [ledgerRow('rcpt-r1', { noteIds: [SHOWN_1] })];
    const { out, skipped } = await judgeTurn({ rows, turn: turnBody({ inContextIds: [CTX_1] }), seam, notes });
    assert.ok(Array.isArray(out));
    assert.equal(out.some((row) => row.pool_source === 'in_context'), false);
    assert.ok(skipped.in_context_error >= 1);
    assert.equal(skipped.parse_error, 0);
  });

  it('keeps the turn when a credit note is missing from the local brain', async () => {
    const notes = new Map([noteRow(SHOWN_1)]); // CTX_MISSING is absent
    const seam = modelSeam();
    const rows = [ledgerRow('rcpt-r1', { noteIds: [SHOWN_1] })];
    const { out, skipped } = await judgeTurn({
      rows, turn: turnBody({ inContextIds: [CTX_MISSING] }), seam, notes,
    });
    assert.ok(Array.isArray(out));
    assert.equal(out.some((row) => row.pool_source === 'in_context'), false);
    assert.equal(skipped.in_context_error, 1);
    // No credit card call was made (the notes could not be read).
    assert.equal(seam.calls.some((call) => !call.isNeed && call.ids.includes(CTX_MISSING)), false);
  });
});

describe('no in_context_ids means no extra call', () => {
  it('makes only the pooled and need calls when in_context_ids is absent', async () => {
    const notes = new Map([noteRow(SHOWN_1)]);
    const seam = modelSeam();
    const rows = [ledgerRow('rcpt-r1', { noteIds: [SHOWN_1] })];
    const { out, skipped } = await judgeTurn({ rows, turn: turnBody(), seam, notes });
    assert.ok(Array.isArray(out));
    assert.equal(out.some((row) => row.pool_source === 'in_context'), false);
    // One pooled notes card + one need card; nothing else.
    assert.equal(seam.calls.length, 2, 'pooled + need only');
    assert.equal(seam.calls.filter((call) => call.isNeed).length, 1);
    assert.equal(skipped.in_context_error, 0);
  });

  it('makes no extra call for an empty list (no error) and counts nothing', async () => {
    const notes = new Map([noteRow(SHOWN_1)]);
    const seam = modelSeam();
    const rows = [ledgerRow('rcpt-r1', { noteIds: [SHOWN_1] })];
    const { skipped } = await judgeTurn({ rows, turn: turnBody({ inContextIds: [] }), seam, notes });
    assert.equal(seam.calls.length, 2, 'no credit call for an empty list');
    assert.equal(skipped.in_context_error, 0);
  });
});

describe('a CTM-side in_context_error is visible in the run summary', () => {
  it('counts one skip and makes no call when the error is non-empty', async () => {
    const notes = new Map([noteRow(SHOWN_1)]);
    const seam = modelSeam();
    const rows = [ledgerRow('rcpt-r1', { noteIds: [SHOWN_1] })];
    const { out, skipped } = await judgeTurn({
      rows, turn: turnBody({ inContextIds: [], inContextError: 'events_unreadable' }), seam, notes,
    });
    assert.ok(Array.isArray(out), 'the turn is still written');
    assert.equal(seam.calls.length, 2, 'no credit call — there is nothing to label');
    assert.equal(out.some((row) => row.pool_source === 'in_context'), false, 'no credit rows');
    assert.equal(skipped.in_context_error, 1, 'the failing CTM read is counted');
  });

  it('still counts once and makes no call when the error arrives beside ids', async () => {
    const notes = new Map([noteRow(SHOWN_1), noteRow(CTX_1)]);
    const seam = modelSeam();
    const rows = [ledgerRow('rcpt-r1', { noteIds: [SHOWN_1] })];
    const { out, skipped } = await judgeTurn({
      rows, turn: turnBody({ inContextIds: [CTX_1], inContextError: 'events_unreadable' }), seam, notes,
    });
    assert.equal(seam.calls.length, 2, 'the error suppresses the credit call');
    assert.equal(out.some((row) => row.pool_source === 'in_context'), false);
    assert.equal(skipped.in_context_error, 1, 'counted exactly once');
  });

  it('treats an empty/absent error as no failure (the normal credit path runs)', async () => {
    const notes = new Map([noteRow(SHOWN_1), noteRow(CTX_1)]);
    const seam = modelSeam();
    const rows = [ledgerRow('rcpt-r1', { noteIds: [SHOWN_1] })];
    const { out, skipped } = await judgeTurn({
      rows, turn: turnBody({ inContextIds: [CTX_1], inContextError: '' }), seam, notes,
    });
    assert.equal(out.filter((row) => row.pool_source === 'in_context').length, 1, 'the credit row is written');
    assert.equal(skipped.in_context_error, 0);
  });
});

// ── The AGENTIC judge for DELIVERED (inject-arm) notes ───────────────────────────────────────
// `runMemoryJudge` routes an ALL-INJECT turn group to the agentic pass and keeps a SHADOW receipt on
// today's single-call path. The agentic pass is driven through its own seams (`runAgentLoop`,
// `recordUsage`), and the loop reads the real `items.txt` the module writes, so these cases exercise the
// real prompt/parse/label mapping with no provider, no network and no database.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mock } = require('node:test');

const agenticMod = require('../memory/memory-judge-agentic');
const modelRoles = require('../llm/model-roles');

const CASE_NOW = Date.parse('2026-11-26T00:00:00Z');
const CASE_OLD = CASE_NOW - 2 * 60 * 60 * 1000; // 2 h old: past MIN_AGE_MS

/** A brain that can resolve the pinned judge model and answer "nothing judged, no prior label". */
function caseBrain(notes) {
  const row = { id: 'prov-case', type: 'openai', api_key: 'invented', base_url: 'http://127.0.0.1:1/v1' };
  return {
    getKnowledge: (id) => notes.get(String(id)) || null,
    getDb: () => ({ prepare: () => ({ get: () => undefined, all: () => [] }) }),
    getCheckpoint: () => null,
    getModelProviderWithKey: () => row,
    getModelProvider: () => row,
  };
}

function caseNote(id, text) {
  return { id, subject: text, predicate: 'is', object: 'recorded', metadata_json: JSON.stringify({}) };
}

/** One ledger row, `listInjections` shape, pinned to a turn (session + prompt). */
function caseLedgerRow(receiptId, { promptId = PROMPT, noteIds = [], arm = 'inject', atMs = CASE_OLD } = {}) {
  return {
    receipt_id: receiptId, session_id: SESSION, prompt_id: promptId, client: 'claude',
    arm, outcome: arm === 'shadow' ? 'selected' : 'delivered', job_kind: 'recall',
    note_ids: noteIds, ranks: noteIds.map((_, index) => index + 1), scores: noteIds.map(() => 0.5), at_ms: atMs,
  };
}

/** A CTM client: one page of ledger rows, and one turn body for every receipt. */
function caseCtmClient(rows) {
  return {
    listInjections: async () => ({ rows, next_cursor: null }),
    getInjectionTurn: async () => ({
      receipt_id: 'rcpt-case-turn', prompt_text: 'What time is the deploy window?',
      reply_text: 'The deploy window is Tuesday 09:00 UTC.', next_prompt_text: '',
    }),
  };
}

/** The judge's single-call seam: the need answer for the need rubric, the pooled card answer otherwise. */
function caseComplete(noteIds) {
  return async ({ system }) => {
    if (String(system).includes('EARLIER sessions')) return '{"needed":"yes"}';
    return JSON.stringify({
      needed: 'yes',
      notes: noteIds.map((id) => ({ id, relevance: 'relevant', usage: 'used' })),
    });
  };
}

/**
 * A loop seam that reads the REAL `items.txt` from its cwd and labels every item it finds there — the
 * item ids are the module's own (`<turn key>\0<index>:<note id>`), so the parse/label path is real.
 */
function caseFakeLoop({ usage = { input: 21, output: 9 }, turns = 4 } = {}) {
  return async (prompt, opts) => {
    const text = fs.readFileSync(path.join(opts.cwd, 'items.txt'), 'utf8');
    const ids = [...text.matchAll(/^ITEM (.+?) \/ PROMPT$/gm)].map((match) => match[1]);
    const labels = ids.map((item) => ({ item, relevance: 'relevant', usage: 'used', needed: 'yes' }));
    return { success: true, output: `\`\`\`json\n${labels.map((l) => JSON.stringify(l)).join('\n')}\n\`\`\``, usage, runMetrics: { turns } };
  };
}

/** A pinned model seam, so the batch never resolves a real provider row. */
function casePinModel(t) {
  return t.mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-case', source: 'role' }));
}

describe('runMemoryJudge: an inject receipt is judged by the agentic pass and its rows say so', () => {
  it('writes one label row plus one note row per shown note, every row judge_method agentic', async (t) => {
    const notes = new Map([[SHOWN_1, caseNote(SHOWN_1, 'deploy window is Tuesday 09:00 UTC')], [SHOWN_2, caseNote(SHOWN_2, 'deploy window is Tuesday 09:00 UTC')]]);
    const pin = casePinModel(t);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'case-run-'));
    const payloads = [];
    const ledger = [];
    try {
      const res = await judge.runMemoryJudge({
        brain: caseBrain(notes),
        ctm: caseCtmClient([caseLedgerRow('rcpt-case-1', { noteIds: [SHOWN_1, SHOWN_2] })]),
        complete: caseComplete([SHOWN_1, SHOWN_2]),
        write: async (payload) => { payloads.push(payload); },
        now: CASE_NOW,
        agentic: {
          runAgentLoop: caseFakeLoop(),
          tmpdir: root,
          recordUsage: async (row) => { ledger.push(row); },
        },
      });
      assert.equal(res.judged, 1, 'one receipt judged');
      assert.equal(payloads.length, 1);
      const rows = payloads[0].rows;
      assert.equal(rows.length, 3, 'the label row plus one row per shown note');
      for (const row of rows) assert.equal(row.judge_method, 'agentic', 'every row of an agentic verdict is tagged agentic');
      const labelRow = rows.find((row) => row.note_id === '');
      assert.equal(labelRow.needed, 'yes', 'the receipt label row carries the single-call need answer');
      assert.deepEqual(rows.filter((row) => row.note_id !== '').map((row) => row.note_id).sort(), [SHOWN_1, SHOWN_2].sort());
      // ONE ledger row per batch, through the injected seam: the batch's tokens and its own feature.
      assert.equal(ledger.length, 1, 'exactly one usage row per batch');
      assert.equal(ledger[0].feature, 'memory-judge-agentic');
      assert.equal(ledger[0].inputTokens, 21);
      assert.equal(ledger[0].outputTokens, 9);
      assert.equal(ledger[0].status, 'ok');
      assert.equal(ledger[0].metadata.items, 2);
      assert.equal(ledger[0].modelId, 'judge-model-x');
      assert.deepEqual(fs.readdirSync(root), [], 'the batch temp dir is removed');
    } finally {
      pin.mock.restore();
    }
  });

  it('routes the inject arm to the agentic pass with NO `enabled`/`judgeBatch` in the seam (the production default)', async (t) => {
    // Production passes NO agentic seam at all (`memory/jobs` → runMemoryJudge({brain, budgetMs})), so the
    // seam object is empty: `enabled` must default ON and the batch judge must default to the MODULE's own
    // (`mod.judgeBatch`, read at call time — hence the patch below). This is what keeps the single-call
    // judge off the delivered arm without any production wiring change.
    const notes = new Map([[SHOWN_1, caseNote(SHOWN_1, 'deploy window is Tuesday 09:00 UTC')]]);
    const payloads = [];
    const ledger = [];
    const itemsSeen = [];
    const patched = t.mock.method(agenticMod, 'judgeBatch', async ({ items }) => {
      itemsSeen.push(items);
      const labels = new Map(items.map((row) => [row.item, { relevance: 'relevant', usage: 'used', needed: 'yes' }]));
      return { ok: true, labels, usage: { input: 5, output: 4 }, turns: 2, latencyMs: 3, model: 'judge-model-x', providerId: 'prov-case', providerType: 'openai' };
    });
    const res = await judge.runMemoryJudge({
      brain: caseBrain(notes),
      ctm: caseCtmClient([caseLedgerRow('rcpt-case-default', { noteIds: [SHOWN_1] })]),
      complete: caseComplete([SHOWN_1]), // the single-call seam: present, but never used for the note verdict
      write: async (payload) => { payloads.push(payload); },
      now: CASE_NOW,
      agentic: { recordUsage: async (row) => { ledger.push(row); } }, // no `enabled`, no `judgeBatch`
    });
    assert.equal(itemsSeen.length, 1, 'the default batch judge received the delivered note');
    assert.equal(res.judged, 1);
    for (const row of payloads[0].rows) assert.equal(row.judge_method, 'agentic', 'the default route is the agentic judge');
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].feature, 'memory-judge-agentic');
    patched.mock.restore();
  });

  it('keeps a shadow receipt on the single-call path: the agentic loop is never called', async () => {
    const notes = new Map([[SHOWN_1, caseNote(SHOWN_1, 'deploy window is Tuesday 09:00 UTC')]]);
    let loopCalls = 0;
    const payloads = [];
    const res = await judge.runMemoryJudge({
      brain: caseBrain(notes),
      ctm: caseCtmClient([caseLedgerRow('rcpt-case-shadow', { noteIds: [SHOWN_1], arm: 'shadow' })]),
      complete: caseComplete([SHOWN_1]),
      write: async (payload) => { payloads.push(payload); },
      now: CASE_NOW,
      agentic: { runAgentLoop: async () => { loopCalls += 1; throw new Error('the agentic loop must not run for a shadow receipt'); } },
    });
    assert.equal(loopCalls, 0, 'a shadow receipt never reaches the agentic loop');
    assert.equal(res.judged, 1, 'it is still judged, on the single-call path');
    for (const row of payloads[0].rows) assert.equal(row.judge_method, 'single', 'the shadow path is the single-call judge');
  });

  it('a failed agentic batch writes NOTHING, is counted, and the next run retries it', async (t) => {
    const notes = new Map([[SHOWN_1, caseNote(SHOWN_1, 'deploy window is Tuesday 09:00 UTC')]]);
    const pin = casePinModel(t);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'case-run-'));
    try {
      const first = [];
      const run1 = await judge.runMemoryJudge({
        brain: caseBrain(notes),
        ctm: caseCtmClient([caseLedgerRow('rcpt-case-fail', { noteIds: [SHOWN_1] })]),
        complete: caseComplete([SHOWN_1]),
        write: async (payload) => { first.push(payload); },
        now: CASE_NOW,
        agentic: { runAgentLoop: async () => ({ success: false, status: 'timeout', output: '', usage: {} }), tmpdir: root, recordUsage: async () => {} },
      });
      assert.equal(first.length, 0, 'no rows are written for a failed batch');
      assert.equal(run1.skipped.agentic_failed, 1, 'the failed batch is counted so a reader sees it');
      // The next tick re-reads the same window: the same receipt is judged again, and this time it labels.
      const second = [];
      const run2 = await judge.runMemoryJudge({
        brain: caseBrain(notes),
        ctm: caseCtmClient([caseLedgerRow('rcpt-case-fail', { noteIds: [SHOWN_1] })]),
        complete: caseComplete([SHOWN_1]),
        write: async (payload) => { second.push(payload); },
        now: CASE_NOW,
        agentic: { runAgentLoop: caseFakeLoop(), tmpdir: root, recordUsage: async () => {} },
      });
      assert.equal(run2.judged, 1, 'the retry judges the receipt');
      assert.equal(second.length, 1, 'and writes its rows');
      assert.equal(second[0].rows.every((row) => row.judge_method === 'agentic'), true);
    } finally {
      pin.mock.restore();
    }
  });

  it('stops after two consecutive failed batches (circuit) and defers the rest, writing nothing', async (t) => {
    const notes = new Map([[SHOWN_1, caseNote(SHOWN_1, 'deploy window is Tuesday 09:00 UTC')]]);
    const pin = casePinModel(t);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'case-run-'));
    const payloads = [];
    let loopCalls = 0;
    try {
      // Three separate turns, one item each: batchSize 1 makes each its own batch.
      const rows = ['t1', 't2', 't3'].map((promptId) => caseLedgerRow(`rcpt-case-${promptId}`, { promptId, noteIds: [SHOWN_1] }));
      const res = await judge.runMemoryJudge({
        brain: caseBrain(notes),
        ctm: caseCtmClient(rows),
        complete: caseComplete([SHOWN_1]),
        write: async (payload) => { payloads.push(payload); },
        now: CASE_NOW,
        agentic: {
          runAgentLoop: async () => { loopCalls += 1; return { success: false, status: 'error', output: '', usage: {} }; },
          tmpdir: root, batchSize: 1, recordUsage: async () => {},
        },
      });
      assert.equal(loopCalls, 2, 'two batches are attempted, then the breaker opens');
      assert.equal(res.skipped.agentic_circuit, 1, 'the third batch is counted as circuit-deferred');
      assert.equal(res.skipped.agentic_failed, 2, 'both attempted batches are counted failed');
      assert.equal(payloads.length, 0, 'a run whose every batch failed writes no rows');
    } finally {
      pin.mock.restore();
    }
  });
});

/** A brain whose `memory_judgments` table is modelled as the set of receipt ids already written for. */
function caseJudgedBrain(notes, judged) {
  const base = caseBrain(notes);
  return {
    ...base,
    getDb: () => ({
      prepare: () => ({
        get: (...args) => (judged.has(String(args[0])) ? { present: 1 } : undefined),
        all: () => [],
      }),
    }),
  };
}

// An ELIGIBLE inject turn whose pooled notes come to zero (empty note_ids)
// was silently dropped: no row was written (so `alreadyJudged` never saw the receipt) while the need
// call still ran on every tick, at full provider cost, forever. The single-call path writes the
// receipt's label row for the same input, so the agentic path must too.
describe('an inject turn whose pooled notes are empty is judged once, not on every run', () => {
  it('run 1 writes the receipt label row; run 2 makes no need call and writes no row', async () => {
    const judged = new Set();
    const notes = new Map();
    const brain = caseJudgedBrain(notes, judged);
    const ledgerRows = [caseLedgerRow('rcpt-case-empty', { noteIds: [] })];
    const payloads = [];
    let completeCalls = 0;
    const complete = async (args) => { completeCalls += 1; return caseComplete([])(args); };
    const write = async (payload) => {
      payloads.push(payload);
      for (const row of payload.rows) judged.add(String(row.receipt_id));
    };

    const run1 = await judge.runMemoryJudge({
      brain, ctm: caseCtmClient(ledgerRows), complete, write, now: CASE_NOW,
      agentic: { recordUsage: async () => {} },
    });
    assert.equal(run1.judged, 1, 'the empty-note receipt is judged');
    assert.equal(payloads.length, 1, 'run 1 writes its rows');
    assert.equal(payloads[0].rows.length, 1, 'exactly the receipt label row — there are no notes to label');
    assert.equal(payloads[0].rows[0].note_id, '');
    assert.equal(payloads[0].rows[0].judge_method, 'agentic');
    assert.equal(payloads[0].rows[0].needed, 'yes', 'the need answer the call above produced');
    assert.equal(completeCalls, 1, 'run 1 made the need call');

    const run2 = await judge.runMemoryJudge({
      brain, ctm: caseCtmClient(ledgerRows), complete, write, now: CASE_NOW,
      agentic: { recordUsage: async () => {} },
    });
    assert.equal(run2.judged, 0, 'run 2 judges nothing: the label row is the idempotence guard');
    assert.equal(payloads.length, 1, 'run 2 writes no row');
    assert.equal(completeCalls, 1, 'run 2 makes no need call');
  });
});
