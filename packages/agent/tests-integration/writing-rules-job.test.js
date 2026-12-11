'use strict';

// The daily `writing-rules` job, the measures population and the maintenance pass,
// through the REAL store on an isolated brain fixture. The model is ALWAYS a stub: no test here makes
// a real call, opens a port or touches the live brain.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const { brainWrite } = require('../loops/brain-write');
const { hashSourceContent } = require('../brain/agent-memory-evidence');
const writing = require('../brain/agent-memory-writing');
const rules = require('../memory/writing-rules');
const { measureTable } = require('../lib/writing-measures');
const writingPairs = require('../memory/writing-pairs');

let testDir = null;
const kv = new Map();
const kvStore = { getKv: (key) => (kv.has(key) ? kv.get(key) : null), setKv: (key, value) => kv.set(key, value) };
const notes = writing.createWritingNotes({ brain, commit: (options) => brainWrite('commitAgentMemory', options) });

// Three words, so the honest proposed rule ("Aim for 3 words.") matches the table exactly and the
// dishonest one ("Aim for 7 words.") does not.
const CHAT = 'ZZ-MARKER-7 one two.';

function insertOwner(seq, { source = 'slack', memory_type = 'message_sent', content, ts }) {
  return brain.insertMemory({ source, memory_type, content, timestamp: ts || `2026-01-01T00:00:${String(seq % 60).padStart(2, '0')}.000Z` });
}

function seedChat(count, content, { prefix = 'seed' } = {}) {
  for (let index = 0; index < count; index += 1) {
    insertOwner(`${prefix}-${index}`, { content, ts: `2026-01-01T00:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000Z` });
  }
}

/**
 * Replace the chat corpus with 60 rows of `content` plus one newer row (`extraTs` keeps two
 * consecutive layouts distinct for the checkpoint), and read back the median the job itself will
 * compute.
 *
 * `measure`/`noun` choose WHICH row the proposed rule quotes (a candidate names one
 * measure and may only quote a number from that measure's own row), so a fixture can pick a measure no
 * earlier test has a rule for and still write a text the job can prove.
 */
function reseedChat(content, prefix, extraTs, { measure = 'words', noun = 'words' } = {}) {
  brain.getDb().prepare("DELETE FROM memories WHERE source = 'slack' AND memory_type = 'message_sent'").run();
  seedChat(60, content, { prefix });
  insertOwner(`${prefix}-extra`, { content, ts: extraTs });
  const row = measureTable(Array(60).fill(content).concat([content])).find((candidate) => candidate.name === measure);
  return { candidateText: `Aim for ${row.p50} ${noun}.`, measure };
}

function agentMemoryOf(id) {
  return JSON.parse(brain.getKnowledge(id).metadata_json).agent_memory;
}
function knowledgeFingerprint() {
  return brain.getDb().prepare('SELECT id, status, superseded_by, metadata_json FROM knowledge ORDER BY id').all()
    .map((row) => `${row.id}|${row.status}|${row.superseded_by}|${row.metadata_json}`).join('\n');
}

/** The model stub: replies are chosen by the section of the prompt, and every call is recorded. */
function makeComplete({ summarize, maintain }) {
  const calls = [];
  const fn = async (messages) => {
    const content = String(messages && messages[0] ? messages[0].content : '');
    calls.push(content);
    if (content.includes('CANDIDATES:')) return typeof maintain === 'function' ? maintain(content) : maintain;
    if (content.includes('TABLE:')) return typeof summarize === 'function' ? summarize(content) : summarize;
    throw new Error(`unexpected model call: ${content.slice(0, 80)}`);
  };
  fn.calls = calls;
  return fn;
}

// The job's runEval is stubbed here, and so is the judge seam it would otherwise resolve for
// itself (llm/model-roles.js task 'writing-eval-judge'). No test in this file may reach a real provider.
const RUN_DEPS = {
  runEval: async () => ({ delta_profile_vs_pairs: { mean: 0.011, ci95: [0.001, 0.021] }, n: 50 }),
  judgeComplete: async () => '[]',
};

function measureBasis({ rows = 60, surface = 'chat' } = {}) {
  return {
    kind: 'measure',
    population: { surface, rows, from: '2026-01-01', to: '2026-01-02', excluded_agent_drafted: 0, exclusion: 'exemplar_only' },
    measures: [{ name: 'words', p10: 3, p50: 3, p90: 3 }],
    model: 'stub', computed_at: '2026-01-01T00:00:00.000Z',
  };
}

function wordingBasis({ surface = 'chat' } = {}) {
  return {
    kind: 'wording',
    population: { surface, rows: 200, from: '2026-01-01', to: '2026-01-02', excluded_agent_drafted: 0, exclusion: 'exemplar_only' },
    support: { value: 0.9, decided: 40, pairs: 40 },
    model: 'stub', computed_at: '2026-01-01T00:00:00.000Z',
  };
}

describe('the writing-rules job', () => {
  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-writing-rules-'));
    cloneDb(testDir);
    brain.setOwner('name', 'Test User');
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('an accepted_final example is absent from the population and counted', () => {
    seedChat(60, CHAT);
    // One agent-drafted example of the chat surface: the accepted-finals path's own row shape.
    brain.insertMemory({
      source: 'memda-writing',
      memory_type: 'writing_exemplar',
      content: 'an agent drafted chat line about the rollout',
      timestamp: '2026-02-01T00:00:00.000Z',
      metadata: JSON.stringify({ origin: 'accepted_final', surface: 'slack_dm', revoked_at: null }),
    });

    const pop = rules.ownerRowsForSurface(brain.getDb(), 'chat');
    assert.equal(pop.population.rows, 60);
    assert.equal(pop.population.excluded_agent_drafted, 1);
    assert.equal(pop.population.exclusion, 'exemplar_only');
    assert.ok(!pop.texts.includes('an agent drafted chat line about the rollout'), 'the agent-drafted row is not in the population');
    assert.equal(pop.newest_at, '2026-01-01T00:00:59.000Z');
  });

  it('of two proposed measure rules, exactly the honest one is stored', async () => {
    // One entry per asked measure, each naming its own measure. The honest entry
    // quotes a number the `words` row holds; the dishonest one claims 7 sentences against a row whose
    // only value is 1, so `validateSummarizedBasis` refuses it (`number_not_in_basis`).
    const complete = makeComplete({
      summarize: JSON.stringify([
        { measure: 'words', summary: 'Aim for 3 words.', how_to_apply: 'Keep it short.' },
        { measure: 'sentences', summary: 'Aim for 7 sentences.', how_to_apply: null },
      ]),
      maintain: JSON.stringify([{ candidate: 1, op: 'add', targets: [], summary: 'Aim for 3 words.', how_to_apply: 'Keep it short.' }]),
    });
    const record = await rules.refreshWritingRules({ db: brain.getDb(), complete, kvStore, nowIso: '2026-01-02T00:00:00.000Z', log: { log() {}, warn() {}, error() {} }, deps: RUN_DEPS });

    assert.equal(record.surfaces.chat.outcome, 'ok');
    assert.equal(record.surfaces.chat.rows, 60);
    assert.equal(record.surfaces.chat.rejected, 1, 'the rule with a number outside the table is rejected');
    assert.equal(record.surfaces.chat.measure.reasons.number_not_in_basis, 1, 'and the record carries the reason code');
    assert.equal(record.surfaces.chat.ops.add, 1);

    const stored = notes.listWritingNotes({ surface: 'chat', statuses: ['active'] }).notes;
    assert.equal(stored.length, 1);
    assert.equal(stored[0].summary, 'Aim for 3 words.');
    assert.equal(stored[0].key, 'writing/chat/measure/words');
    assert.equal(stored[0].basis.kind, 'measure');
  });

  it('the run record holds the counts and no row text', () => {
    const record = JSON.parse(kvStore.getKv(rules.LAST_RUN_KEY));
    assert.equal(record.at, '2026-01-02T00:00:00.000Z');
    for (const surface of rules.SURFACES) {
      const entry = record.surfaces[surface];
      assert.ok(entry && typeof entry.outcome === 'string');
      assert.equal(typeof entry.rows, 'number');
      assert.equal(typeof entry.rejected, 'number');
      assert.deepEqual(Object.keys(entry.ops).sort(),
        ['add', 'keep', 'merge', 'owner_removed', 'same_as_stated', 'update']);
      // `failed` is the count of ops the store REFUSED for a reason other than an owner removal: what
      // was written, not what was decided. Nothing was refused in this run.
      assert.deepEqual(entry.failed, { count: 0, codes: {} });
    }
    assert.equal(JSON.stringify(record).includes('ZZ-MARKER-7'), false, 'no row text in the record');
  });

  it('a surface with 49 rows stores nothing and records too_few_rows', async () => {
    for (let index = 0; index < 49; index += 1) {
      insertOwner(`email-${index}`, { source: 'email', memory_type: 'email_sent', content: 'a short mailed note', ts: `2026-01-03T00:${String(index).padStart(2, '0')}:00.000Z` });
    }
    const complete = makeComplete({ summarize: '[]', maintain: '[]' });
    const record = await rules.refreshWritingRules({ db: brain.getDb(), complete, kvStore, nowIso: '2026-01-03T00:00:00.000Z', log: { log() {}, warn() {}, error() {} }, deps: RUN_DEPS });
    assert.equal(record.surfaces.email.outcome, 'too_few_rows');
    assert.equal(notes.listWritingNotes({ surface: 'email', statuses: ['active'] }).notes.length, 0);
  });

  it('a rerun with unchanged rows and pairs makes no model call and no write', async () => {
    const complete = makeComplete({ summarize: '[]', maintain: '[]' });
    const before = knowledgeFingerprint();
    const record = await rules.refreshWritingRules({ db: brain.getDb(), complete, kvStore, nowIso: '2026-01-04T00:00:00.000Z', log: { log() {}, warn() {}, error() {} }, deps: RUN_DEPS });
    assert.equal(record.surfaces.chat.outcome, 'input_unchanged');
    assert.equal(record.surfaces.email.outcome, 'input_unchanged');
    assert.equal(complete.calls.length, 0, 'no model call');
    assert.equal(knowledgeFingerprint(), before, 'no knowledge row changed');
  });

  it('a run whose model call throws records a short code and no row or exception text', async () => {
    insertOwner('explode-1', { content: 'ZZ-MARKER-7 a newer line.', ts: '2026-01-01T00:02:00.000Z' });
    // The measures the previous run declined are not asked again until their row moves, so
    // the map is cleared here to leave the run an open measure to ask about (and to throw on).
    kv.set(`${rules.DECLINED_PREFIX}chat`, JSON.stringify({}));
    const before = knowledgeFingerprint();
    const complete = makeComplete({
      summarize: () => { throw new Error('stub exploded with ZZ-MARKER-7'); },
      maintain: '[]',
    });
    const record = await rules.refreshWritingRules({ db: brain.getDb(), complete, kvStore, nowIso: '2026-01-06T00:00:00.000Z', log: { log() {}, warn() {}, error() {} }, deps: RUN_DEPS });

    const chat = record.surfaces.chat;
    assert.equal(chat.outcome, 'error');
    assert.match(chat.code, /^[a-z0-9_]+$/, 'a short code, never the exception text');
    const text = JSON.stringify(record);
    assert.equal(text.includes('ZZ-MARKER-7'), false, 'no row text');
    assert.equal(text.includes('stub exploded'), false, 'no exception text');
    assert.equal(text.includes('stack'), false, 'no stack');
    assert.equal(knowledgeFingerprint(), before, 'a failed run writes nothing');
    // A failed run does not checkpoint, so the next run retries the same input.
    assert.equal(JSON.parse(kvStore.getKv(`${rules.CHECKPOINT_PREFIX}chat`)).rows, 60, 'the checkpoint still holds the last finished run');
  });

  it('moved numbers write a new revision under the same key, superseding the old row', async () => {
    const oldId = notes.listWritingNotes({ surface: 'chat', statuses: ['active'] }).notes[0].id;
    brain.getDb().prepare("DELETE FROM memories WHERE source = 'slack' AND memory_type = 'message_sent'").run();
    seedChat(60, 'one two three four five.', { prefix: 'moved' });
    insertOwner('moved-extra', { content: 'one two three four five six.', ts: '2026-01-01T00:01:30.000Z' });

    // The honest rule for the moved corpus: read the number the job itself will compute.
    const movedTable = measureTable(Array(60).fill('one two three four five.').concat('one two three four five six.'));
    const words = movedTable.find((row) => row.name === 'words');
    const summary = `Aim for ${words.p50} words.`;

    const complete = makeComplete({
      summarize: JSON.stringify([{ measure: 'words', summary, how_to_apply: null }]),
      maintain: '[]',
    });
    const record = await rules.refreshWritingRules({ db: brain.getDb(), complete, kvStore, nowIso: '2026-01-05T00:00:00.000Z', log: { log() {}, warn() {}, error() {} }, deps: RUN_DEPS });
    assert.equal(record.surfaces.chat.outcome, 'ok');
    // Hides the stored rule first: its text quotes the OLD number, which today's row no longer
    // holds. The disputed twin is then shown and updated, so the key is reused, never forked.
    assert.equal(record.surfaces.chat.measure.hidden, 1);
    assert.equal(record.surfaces.chat.ops.update, 1, 'the twin path, not a second add');

    const active = notes.listWritingNotes({ surface: 'chat', statuses: ['active'] }).notes;
    assert.equal(active.length, 1);
    assert.equal(active[0].summary, summary);
    assert.equal(active[0].key, 'writing/chat/measure/words', 'same key');
    assert.equal(active[0].revision, 2, 'a new revision');

    const old = brain.getKnowledge(oldId);
    assert.equal(old.status, 'superseded');
    assert.equal(old.superseded_by, active[0].id);
  });

  it('same_as_stated supersedes the learned rule into the stated note; removed writes nothing', async () => {
    const body = 'Never open with Thank you.';
    const memory = brain.insertMemory({ source: 'memda-chat', memory_type: 'user_message', content: body, timestamp: '2026-05-01T10:00:00.000Z' });
    const row = brain.getMemory(memory.id);
    const stated = await notes.writeStated({
      summary: body, body, surface: 'chat',
      evidence: [{ source_id: memory.id, revision: hashSourceContent(row.content), role: 'user', quote: body }],
      context: { session_id: 'stated-1', repository_id: '/repo/stated-1', allow_global: false, native_memory: null },
    });
    assert.equal(stated.ok, true, JSON.stringify(stated));

    const learned = await notes.writeSummarized({ summary: 'Prefer the concrete noun.', surface: 'chat', basis: wordingBasis() });
    assert.equal(learned.ok, true, JSON.stringify(learned));

    // A removed rule the stub says one candidate restates.
    const doomed = await notes.writeSummarized({ summary: 'Stale removed rule.', surface: 'chat', basis: wordingBasis() });
    assert.equal(doomed.ok, true, JSON.stringify(doomed));
    const forgotten = await notes.forgetWritingNote(doomed.id, { reason: 'owner removed' });
    assert.equal(forgotten.ok, true, JSON.stringify(forgotten));

    const complete = makeComplete({
      maintain: JSON.stringify([
        { candidate: 1, op: 'same_as_stated', targets: [stated.id], summary: '', how_to_apply: '' },
        { candidate: 2, op: 'removed', targets: [doomed.id], summary: '', how_to_apply: '' },
      ]),
    });
    const result = await rules.maintainRules({
      db: brain.getDb(), surface: 'chat', complete, notes, table: [], heldout: [],
      nowIso: '2026-06-01T00:00:00.000Z', log: { warn() {} },
      // The exact-twin shortcut is the ENGINE's own step (a); this case is the model's decision.
      sameText: () => false,
      candidates: [
        { summary: 'Prefer the concrete noun.', how_to_apply: null, basis: wordingBasis() },
        { summary: 'Stale removed rule.', how_to_apply: null, basis: wordingBasis() },
      ],
    });
    assert.equal(result.ops.same_as_stated, 1);
    assert.equal(result.ops.owner_removed, 1, 'a removed rule writes nothing');
    const absorbed = brain.getKnowledge(learned.id);
    assert.equal(absorbed.status, 'superseded');
    assert.equal(absorbed.superseded_by, stated.id, 'the learned rule points at the stated note');
    assert.equal(brain.getKnowledge(stated.id).status, 'active');
  });

  it('a good merge leaves one active rule with basis.merged_from; a failed one changes nothing', async () => {
    const first = await notes.writeSummarized({ summary: 'Keep sentences plain.', surface: 'chat', basis: wordingBasis() });
    const second = await notes.writeSummarized({ summary: 'Avoid stacked clauses.', surface: 'chat', basis: wordingBasis() });
    assert.equal(first.ok && second.ok, true, JSON.stringify([first, second]));

    const mergeDecision = makeComplete({
      maintain: JSON.stringify([{ candidate: 1, op: 'merge', targets: [first.id, second.id], summary: 'Write one clause at a time.', how_to_apply: null }]),
    });
    const merged = await rules.maintainRules({
      db: brain.getDb(), surface: 'chat', complete: mergeDecision, notes, table: [], heldout: [],
      nowIso: '2026-06-02T00:00:00.000Z', log: { warn() {} },
      verifyStatement: async () => ({ ok: true, support: 0.9, decided: 30 }),
      candidates: [{ summary: 'Write one clause at a time.', how_to_apply: null, basis: wordingBasis() }],
    });
    assert.equal(merged.ops.merge, 1);
    assert.equal(merged.rejected, 0);

    const learned = notes.listWritingNotes({ surface: 'chat', statuses: ['active'] }).notes
      .filter((note) => note.origin === 'summarized' && note.basis && note.basis.kind === 'wording');
    assert.equal(learned.length, 1, 'exactly one learned rule survives the merge');
    assert.equal(learned[0].summary, 'Write one clause at a time.');
    assert.deepEqual(learned[0].basis.merged_from, [first.id, second.id]);
    for (const id of [first.id, second.id]) {
      const row = brain.getKnowledge(id);
      assert.equal(row.status, 'superseded');
      assert.equal(row.superseded_by, learned[0].id, 'both merged rows point at the new one');
    }

    // The bad half: the same shape, but the rewritten text does not verify. Two FRESH active rules
    // and a candidate text no stored rule already carries, so the engine's free twin step (a) does
    // not short-circuit the model and the decision actually reaches `verify`, which refuses it.
    const third = await notes.writeSummarized({ summary: 'Prefer the active voice.', surface: 'chat', basis: wordingBasis() });
    const fourth = await notes.writeSummarized({ summary: 'Avoid the passive construction.', surface: 'chat', basis: wordingBasis() });
    assert.equal(third.ok && fourth.ok, true, JSON.stringify([third, fourth]));
    const badDecision = makeComplete({
      maintain: JSON.stringify([{ candidate: 1, op: 'merge', targets: [third.id, fourth.id], summary: 'Write one clause at a time, then pause.', how_to_apply: null }]),
    });
    const before = knowledgeFingerprint();
    const failed = await rules.maintainRules({
      db: brain.getDb(), surface: 'chat', complete: badDecision, notes, table: [], heldout: [],
      nowIso: '2026-06-03T00:00:00.000Z', log: { warn() {} },
      verifyStatement: async () => ({ ok: false, support: 0.2, decided: 30 }),
      candidates: [{ summary: 'Write one clause at a time, then pause.', how_to_apply: null, basis: wordingBasis() }],
    });
    assert.equal(failed.ops.merge, 0);
    assert.equal(failed.rejected, 1, 'the unverified rewrite is one rejection');
    assert.equal(knowledgeFingerprint(), before, 'every row is left exactly as it was');
  });

  it('a wording rule that fails re-verification becomes disputed and comes back when it passes', async () => {
    const heldout = [];
    for (let index = 0; index < 30; index += 1) {
      heldout.push({ id: `p${index}`, original: `original sentence number ${index} about the rollout`, neutral: `neutral sentence number ${index}` });
    }
    const stored = await notes.writeSummarized({ summary: 'Use short clauses.', surface: 'document', basis: wordingBasis({ surface: 'document' }) });
    assert.equal(stored.ok, true, JSON.stringify(stored));

    // The judge sees ONE sentence at a time and answers yes/no, so the stub reads the
    // sentence it is shown (`original ...` / `neutral ...` here) instead of an A/B label from the prompt.
    const reply = (verdict) => async (messages) => {
      const content = String(messages[0].content);
      const body = content.slice(content.indexOf('\n\n') + 2);
      return JSON.stringify(body.split('\n').map((line) => {
        const sentence = line.replace(/^\d+\.\s*/, '');
        if (verdict === 'fail') return 'no';
        return sentence.startsWith('original ') ? 'yes' : 'no';
      }));
    };

    // Three failing judgments (the first plus two confirmations) -> the rule becomes disputed.
    const failed = await rules.reverifyWordingRules({
      surface: 'document', heldout, complete: reply('fail'), notes, log: { log() {} },
    });
    assert.equal(failed.not_shown, 1);
    assert.equal(failed.flipped, 1);
    assert.equal(brain.getKnowledge(stored.id).status, 'disputed');
    assert.equal(brain.getKnowledge(stored.id).status === 'retracted', false, 'a hidden rule is never deleted');

    const passed = await rules.reverifyWordingRules({
      surface: 'document', heldout, complete: reply('pass'), notes, log: { log() {} },
    });
    assert.equal(passed.shown, 1);
    assert.equal(brain.getKnowledge(stored.id).status, 'active');
  });

  it('across runs the row count never falls and the stated note is byte-identical', async () => {
    const statedRow = notes.listWritingNotes({ surface: 'chat', statuses: ['active', 'disputed'] })
      .notes.find((note) => note.origin === 'stated');
    const before = agentMemoryOf(statedRow.id).summary;
    let count = brain.getDb().prepare('SELECT COUNT(*) AS n FROM knowledge').get().n;
    for (const at of ['2026-07-01T00:00:00.000Z', '2026-07-02T00:00:00.000Z', '2026-07-03T00:00:00.000Z']) {
      seedChat(1, `a fresh chat line at ${at}`, { prefix: `growth-${at}` });
      const complete = makeComplete({
        summarize: JSON.stringify([{ measure: 'words', summary: 'Aim for 3 words.', how_to_apply: null }]),
        maintain: '[]',
      });
      await rules.refreshWritingRules({ db: brain.getDb(), complete, kvStore, nowIso: at, log: { log() {}, warn() {}, error() {} }, deps: RUN_DEPS });
      const next = brain.getDb().prepare('SELECT COUNT(*) AS n FROM knowledge').get().n;
      assert.ok(next >= count, 'the number of rows ever written never falls');
      count = next;
    }
    assert.equal(agentMemoryOf(statedRow.id).summary, before, 'the stated note is byte-identical');
  });

  it('an add stores the candidate\'s own words: a model rewording never reaches the store', async () => {
    // A measure with no rule yet: the rule this run writes is the run's own `add`.
    const { candidateText, measure } = reseedChat('one two three four five six.', 'own-words', '2026-01-01T00:03:00.000Z',
      { measure: 'words_per_sentence', noun: 'words per sentence' });

    // The summarize call proposes the candidate; the maintain call answers `add` with a REWORDED
    // summary ("Aim for 99 words.", which no basis proves) and its own advice.
    const complete = makeComplete({
      summarize: JSON.stringify([{ measure, summary: candidateText, how_to_apply: 'Keep it tight.' }]),
      maintain: JSON.stringify([{ candidate: 1, op: 'add', targets: [], summary: 'Aim for 99 words.', how_to_apply: 'model advice' }]),
    });
    const record = await rules.refreshWritingRules({ db: brain.getDb(), complete, kvStore, nowIso: '2026-08-01T00:00:00.000Z', log: { log() {}, warn() {}, error() {} }, deps: RUN_DEPS });

    assert.equal(record.surfaces.chat.ops.add, 1);
    assert.equal(record.surfaces.chat.failed.count, 0, 'the candidate the job proved is storable as it stands');

    const stored = notes.listWritingNotes({ surface: 'chat', statuses: ['active'] }).notes
      .find((note) => note.summary === candidateText);
    assert.ok(stored, 'the candidate the job proved is stored');
    assert.equal(Buffer.compare(Buffer.from(stored.summary), Buffer.from(candidateText)), 0, 'byte-identical to the candidate');
    assert.equal(stored.how_to_apply, 'Keep it tight.', 'the advice is the candidate\'s own, not the model\'s');
    assert.equal(stored.basis.kind, 'measure');

    const everything = JSON.stringify(notes.listWritingNotes({ surface: 'chat', statuses: ['active', 'disputed', 'superseded'] }).notes);
    assert.equal(everything.includes('Aim for 99 words.'), false, 'the rewording no verify saw is nowhere in the store');
    assert.equal(everything.includes('model advice'), false);
  });

  it('an add the model sent with no summary at all still stores the candidate, not nothing', async () => {
    const { candidateText, measure } = reseedChat('alpha beta gamma delta.', 'no-summary', '2026-01-01T00:04:00.000Z',
      { measure: 'sentences', noun: 'sentence' });

    const complete = makeComplete({
      summarize: JSON.stringify([{ measure, summary: candidateText, how_to_apply: null }]),
      maintain: JSON.stringify([{ candidate: 1, op: 'add', targets: [] }]),
    });
    // Earlier runs declined the measures their rows did not move; this run asks again.
    kv.set(`${rules.DECLINED_PREFIX}chat`, JSON.stringify({}));
    const record = await rules.refreshWritingRules({ db: brain.getDb(), complete, kvStore, nowIso: '2026-08-02T00:00:00.000Z', log: { log() {}, warn() {}, error() {} }, deps: RUN_DEPS });

    assert.equal(record.surfaces.chat.ops.add, 1, 'an `add` with no summary is still the candidate\'s add');
    assert.equal(record.surfaces.chat.failed.count, 0);
    const stored = notes.listWritingNotes({ surface: 'chat', statuses: ['active'] }).notes
      .find((note) => note.summary === candidateText);
    assert.ok(stored, 'the candidate is stored even though the model wrote no text');
    assert.equal(Buffer.compare(Buffer.from(stored.summary), Buffer.from(candidateText)), 0, 'byte-identical to the candidate');
    assert.equal(stored.how_to_apply, null);
  });

  it('counts an op the store refused as `failed`, never as an add', async () => {
    const { candidateText, measure } = reseedChat('one two three four five six seven.', 'refused', '2026-01-01T00:05:00.000Z',
      { measure: 'blocks', noun: 'block' });

    // A store that refuses the write: the decision was an `add`, the write did not happen, so the
    // record must not say `add: 1`. Nothing on the surface stored anything (the facade is the store).
    const stored = [];
    const refusing = {
      listWritingNotes: () => ({ ok: true, notes: [] }),
      writeSummarized: async (args) => { stored.push(args); return { ok: false, reason: 'invalid_basis' }; },
      updateSummarized: async (args) => { stored.push(args); return { ok: false, reason: 'invalid_basis' }; },
    };
    const complete = makeComplete({
      summarize: JSON.stringify([{ measure, summary: candidateText, how_to_apply: null }]),
      maintain: JSON.stringify([{ candidate: 1, op: 'add', targets: [] }]),
    });
    // Ask about this measure again (the map the last run wrote is not carried over).
    kv.set(`${rules.DECLINED_PREFIX}chat`, JSON.stringify({}));
    const record = await rules.refreshWritingRules({
      db: brain.getDb(), complete, notes: refusing, kvStore, nowIso: '2026-08-03T00:00:00.000Z',
      log: { log() {}, warn() {}, error() {} }, deps: RUN_DEPS,
    });

    const chat = record.surfaces.chat;
    assert.equal(chat.outcome, 'ok');
    assert.equal(chat.ops.add, 0, 'a refused write is not an add');
    assert.equal(chat.ops.owner_removed, 0);
    assert.equal(chat.failed.count, 1);
    assert.deepEqual(chat.failed.codes, { invalid_basis: 1 }, 'the store\'s own short code, nothing longer');
    assert.equal(stored.length, 1, 'the one write the store refused');
    assert.equal(stored[0].summary, candidateText);
  });

  it('the descriptor is a daily home job and the freshness list names it', async () => {
    const descriptor = rules.writingRulesJobDescriptor({ runIfHome: () => null });
    assert.equal(descriptor.name, 'writing-rules');
    assert.equal(descriptor.placement, 'home');
    assert.equal(descriptor.intervalMs, 24 * 60 * 60 * 1000);
    assert.equal(descriptor.startDelayMs === 30 * 60 * 1000, true);

    const registered = [];
    writingPairs.registerWritingPairsJob({ scheduler: { register: (d) => registered.push(d) }, runIfHome: () => null });
    assert.ok(registered.some((d) => d.name === 'writing-rules'), 'registered beside the existing descriptors');

    // The freshness source: a job that has not run in two intervals is named by the existing alert,
    // read through the REAL freshness descriptor (the same seam the fleet alerts on).
    const staleRecord = { getKv: () => JSON.stringify({ at: '2026-01-01T00:00:00.000Z' }) };
    const stale = rules.writingRulesFreshness(staleRecord, { nowMs: Date.parse('2026-03-01T00:00:00.000Z') });
    assert.equal(stale[0].source, 'writing-rules');
    assert.equal(stale[0].state, 'stale');
    assert.equal(rules.writingRulesFreshness({ getKv: () => null }, { nowMs: 0 })[0].state, 'unknown');

    const freshnessJob = writingPairs.voiceFreshnessJobDescriptor({
      runIfHome: (name, run) => run(),
      log: { log() {} },
      deps: {
        openDb: () => ({}),
        freshness: () => [],
        reportStaleSources: async () => ({ alerted: [], cleared: [] }),
        kvStore: () => staleRecord,
        jobFreshness: (kv, nowMs) => rules.writingRulesFreshness(kv, { nowMs: Date.parse('2026-03-01T00:00:00.000Z') }),
      },
    });
    const verdict = await freshnessJob.run();
    assert.deepEqual(verdict.stale_sources, ['writing-rules'], 'the existing stale-source alert names it');
  });

  // The pair read is per SURFACE, and the run record says how many pairs fed each
  // rule surface, plus the pairs that belong to no rule surface at all (`unresolved` alone — `text`
  // is a rule surface now, so its pairs are read and counted with every other surface).
  it('pairsForSurface reads one surface; the record carries its pairs and the rest', async () => {
    const insertPair = (sourceId, { surface, split, content }) => brain.insertMemory({
      source: 'memda-writing',
      memory_type: 'writing_pair',
      source_id: sourceId,
      content,
      timestamp: '2026-09-01T00:00:00.000Z',
      metadata: JSON.stringify({
        surface,
        register: surface === 'document' ? 'document' : 'message',
        neutral: `neutral ${sourceId}`,
        origin: 'synthetic',
        split,
        fp_rank: 1,
        revoked_at: null,
        source_memory_id: null,
        built_with: { model: null, prompt_sha: writingPairs.promptSha() },
      }),
    });
    insertPair('pair-email-train', { surface: 'email', split: 'train', content: 'email original one about the renewal' });
    insertPair('pair-email-held', { surface: 'email', split: 'heldout', content: 'email original two about the renewal' });
    insertPair('pair-chat-train', { surface: 'chat', split: 'train', content: 'chat original about the rollout' });
    insertPair('pair-text-train', { surface: 'text', split: 'train', content: 'text original about dinner plans' });

    const email = rules.pairsForSurface(brain.getDb(), 'email');
    assert.deepEqual(email.train.map((pair) => pair.original), ['email original one about the renewal']);
    assert.deepEqual(email.heldout.map((pair) => pair.original), ['email original two about the renewal']);
    assert.deepEqual(email.other, { text: 1, unresolved: 0 }, 'a text pair is never an email pair');

    const chat = rules.pairsForSurface(brain.getDb(), 'chat');
    assert.deepEqual(chat.train.map((pair) => pair.original), ['chat original about the rollout']);
    assert.deepEqual(chat.other, { text: 1, unresolved: 0 });

    // A FRESH kv store, so every surface runs and no checkpoint from the tests above hides a count.
    const freshKv = new Map();
    const record = await rules.refreshWritingRules({
      db: brain.getDb(),
      complete: makeComplete({ summarize: '[]', maintain: '[]' }),
      kvStore: { getKv: (key) => (freshKv.has(key) ? freshKv.get(key) : null), setKv: (key, value) => freshKv.set(key, value) },
      nowIso: '2026-09-02T00:00:00.000Z',
      log: { log() {}, warn() {}, error() {} },
      deps: RUN_DEPS,
    });
    assert.deepEqual(record.surfaces.email.pairs, { train: 1, heldout: 1 });
    assert.deepEqual(record.surfaces.chat.pairs, { train: 1, heldout: 0 });
    assert.deepEqual(record.surfaces.text.pairs, { train: 1, heldout: 0 }, 'a text pair feeds the text surface');
    assert.deepEqual(record.surfaces.document.pairs, { train: 0, heldout: 0 });
    assert.deepEqual(record.pairs_without_rule_surface, { unresolved: 0 }, 'every surfaced pair is governed; nothing is unresolved');
    // The counts are stated ONCE, at the top of the record — no surface entry repeats them.
    for (const name of Object.keys(record.surfaces)) {
      assert.equal('pairs_without_rule_surface' in record.surfaces[name], false, `${name} must not repeat the top-level counts`);
    }
  });

  // `text` — the owner's iMessage/SMS sent rows — is a rule SURFACE, and its own data
  // floor decides. The chat-only filters (the self-DM exclusion and the slack-source guard in
  // `ownerRowsForSurface`) are never applied to it: these rows carry `source='imessage'`, so a chat
  // treated them as 0 rows and this reads 49 / 50.
  it('the job measures text at 50 rows and records too_few_rows at 49', async () => {
    const TEXT = 'send the plan tonight';
    const textRowsPath = "DELETE FROM memories WHERE source IN ('imessage','sms') AND memory_type = 'message_sent'";
    const seedText = (count) => {
      brain.getDb().prepare(textRowsPath).run();
      for (let index = 0; index < count; index += 1) {
        insertOwner(`text-${index}`, {
          source: 'imessage',
          memory_type: 'message_sent',
          content: TEXT,
          ts: `2026-04-01T${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}:00.000Z`,
        });
      }
    };
    const freshKv = () => {
      const store = new Map();
      return { getKv: (key) => (store.has(key) ? store.get(key) : null), setKv: (key, value) => store.set(key, value) };
    };
    const calm = { log() {}, warn() {}, error() {} };
    const words = measureTable(Array(50).fill(TEXT)).find((row) => row.name === 'words');
    const summary = `Aim for ${words.p50} words.`;

    // 49 rows: below the floor. Nothing is stored and the surface costs no model call.
    seedText(49);
    const shortRun = await rules.refreshWritingRules({
      db: brain.getDb(), complete: async () => '[]', kvStore: freshKv(),
      nowIso: '2026-04-01T00:00:00.000Z', log: calm, deps: RUN_DEPS,
    });
    assert.equal(shortRun.surfaces.text.outcome, 'too_few_rows');
    assert.equal(shortRun.surfaces.text.rows, 49, 'every imessage row is read as a text row');
    assert.equal(notes.listWritingNotes({ surface: 'text', statuses: ['active'] }).notes.length, 0);

    // 50 rows: the job measures text and stores a measure rule on surface `text`.
    seedText(50);
    const complete = async (messages) => {
      const content = String(messages[0].content);
      if (content.includes('SURFACE: text') && content.includes('TABLE:')) {
        return JSON.stringify([{ measure: 'words', summary, how_to_apply: 'Keep it to one line.' }]);
      }
      if (content.includes('CANDIDATES:')) {
        return JSON.stringify([{ candidate: 1, op: 'add', targets: [], summary, how_to_apply: 'Keep it to one line.' }]);
      }
      return '[]';
    };
    const run = await rules.refreshWritingRules({
      db: brain.getDb(), complete, kvStore: freshKv(),
      nowIso: '2026-04-02T00:00:00.000Z', log: calm, deps: RUN_DEPS,
    });
    assert.equal(run.surfaces.text.outcome, 'ok');
    assert.equal(run.surfaces.text.rows, 50);
    const stored = notes.listWritingNotes({ surface: 'text', statuses: ['active'] }).notes;
    assert.equal(stored.length, 1, JSON.stringify(run.surfaces.text.ops));
    assert.equal(stored[0].key, 'writing/text/measure/words');
    assert.equal(stored[0].surface, 'text', 'the rule is filed under the text surface');
    assert.equal(stored[0].basis.kind, 'measure');
    assert.equal(stored[0].summary, summary);
  });

  // ── The wording step judges ONE sentence at a time with a yes/no answer, and acceptance is a
  // 95% Wilson lower bound above chance. Every judge below is a stub that reads the sentences it is
  // shown; no test here makes a real call, opens a port or touches the live brain.
  const profile = require('../memory/writing-profile');
  const STATEMENT = 'The original names one clear owner in the first line.';

  /** The line grammar `judgeMessages` builds: `N. <sentence>`, after the statement and the question. */
  function sentencesOf(content) {
    const body = String(content).slice(String(content).indexOf('\n\n') + 2);
    return body.split('\n').map((line) => line.replace(/^\d+\.\s*/, ''));
  }

  /** `count` distinct fixture pairs whose sentences a stub can look up by SIDE. */
  function pairFixture(prefix, count) {
    const pairs = [];
    const side = new Map();
    for (let index = 0; index < count; index += 1) {
      const original = `${prefix} original ${index} names one clear owner and a short plan`;
      const neutral = `${prefix} neutral ${index} names a single owner and a brief note`;
      pairs.push({ id: `${prefix}-${index}`, original, neutral });
      side.set(original, 'original');
      side.set(neutral, 'neutral');
    }
    return { pairs, side };
  }

  /** At least `foldB` pairs whose original lands in fold B, plus `foldA` in the proposer's fold. */
  function foldFixture(prefix, { foldA = 2, foldB = 40 } = {}) {
    const byFold = { a: [], b: [] };
    const side = new Map();
    for (let index = 0; byFold.a.length < foldA || byFold.b.length < foldB; index += 1) {
      const original = `${prefix} original ${index} names one clear owner and a short plan`;
      const neutral = `${prefix} neutral ${index} names a single owner and a brief note`;
      const pair = { id: `${prefix}-${index}`, original, neutral };
      byFold[profile.foldOf(original)].push(pair);
      side.set(original, 'original');
      side.set(neutral, 'neutral');
    }
    return { train: byFold.a.slice(0, foldA).concat(byFold.b.slice(0, foldB)), side };
  }

  /** Each sentence is answered `yes` with probability `q` by its side. Seeded, deterministic. */
  function sideJudge(side, { qOriginal = 1, qNeutral = 0, seed = 1, failRate = 0 } = {}) {
    const random = profile.mulberry32(seed);
    return async (messages) => {
      if (failRate > 0 && random() < failRate) throw new Error('stub transport failure');
      const content = String(messages[0].content);
      if (content.startsWith(profile.PROPOSE_PROMPT)) return JSON.stringify([STATEMENT]);
      return JSON.stringify(sentencesOf(content).map((sentence) => {
        const q = side.get(sentence) === 'original' ? qOriginal : qNeutral;
        return random() < q ? 'yes' : 'no';
      }));
    };
  }

  /** One scripted verdict per JUDGMENT (a 40-pair held-out set is 4 batches of 20). */
  function scriptedJudge(side, verdicts, callsPerJudgment = 4) {
    let call = 0;
    return async (messages) => {
      const verdict = verdicts[Math.floor(call / callsPerJudgment)] || 'fail';
      call += 1;
      return JSON.stringify(sentencesOf(String(messages[0].content)).map((sentence) => (
        verdict === 'pass' && side.get(sentence) === 'original' ? 'yes' : 'no'
      )));
    };
  }

  /** An in-memory `notes` facade with one stored wording rule; every `setShown` call is recorded. */
  function memoryNotes({ id = 'rule-1', status = 'active', summary = STATEMENT } = {}) {
    const writes = [];
    const state = new Map([[id, status]]);
    return {
      writes,
      state,
      listWritingNotes: ({ statuses }) => ({
        ok: true,
        notes: [...state.entries()].filter(([, value]) => statuses.includes(value))
          .map(([noteId, value]) => ({ id: noteId, status: value, summary, basis: { kind: 'wording' } })),
      }),
      setShown: (noteId, shown) => {
        writes.push({ id: noteId, shown });
        state.set(noteId, shown ? 'active' : 'disputed');
        return { ok: true, changed: true };
      },
    };
  }

  it('an admitted statement carries a held-out proof; one that only passes fold B is refused', async () => {
    const fold = foldFixture('admit', { foldB: 44 });
    const heldout = pairFixture('admit-h', 40);
    const both = new Map([...fold.side, ...heldout.side]);

    const admitted = await rules.wordingCandidates({
      pairs: { train: fold.train, heldout: heldout.pairs }, population: { surface: 'chat' },
      complete: sideJudge(both, { qOriginal: 1, qNeutral: 0 }), model: null, computedAt: '2026-11-19T00:00:00.000Z',
    });
    assert.equal(admitted.kept.length, 1, JSON.stringify(admitted.reasons));
    assert.equal(admitted.kept[0].summary, STATEMENT);
    assert.equal(admitted.kept[0].basis.kind, 'wording');
    assert.equal(admitted.kept[0].basis.support.sample, 'heldout', 'the stored proof is the held-out one');
    assert.equal(admitted.kept[0].basis.support.method, 'single_sentence');
    assert.equal(admitted.kept[0].basis.support.pairs, 40);
    assert.equal(admitted.kept[0].basis.support.decided, 40);
    assert.equal(admitted.kept[0].basis.support.value, 1);
    assert.equal(admitted.reasons.not_confirmed_heldout, 0);

    // The same stub on the fold-B sentences; a seeded coin on the held-out ones (which fails here).
    const coin = profile.mulberry32(4);
    const foldBOnly = async (messages) => {
      const content = String(messages[0].content);
      if (content.startsWith(profile.PROPOSE_PROMPT)) return JSON.stringify([STATEMENT]);
      return JSON.stringify(sentencesOf(content).map((sentence) => {
        if (sentence.startsWith('admit-h ')) return coin() < 0.5 ? 'yes' : 'no';
        return sentence.startsWith('admit original ') ? 'yes' : 'no';
      }));
    };
    const refused = await rules.wordingCandidates({
      pairs: { train: fold.train, heldout: heldout.pairs }, population: { surface: 'chat' },
      complete: foldBOnly, model: null, computedAt: '2026-11-19T00:00:00.000Z',
    });
    assert.equal(refused.kept.length, 0, JSON.stringify(refused.reasons));
    assert.equal(refused.reasons.not_confirmed_heldout, 1, 'fold B passed; the held-out proof is what refused it');
    assert.equal(refused.reasons.support_not_above_chance + refused.reasons.discordant_below_min, 0);

    // The recorded `pairs` is what was JUDGED (`VERIFY_PAIRS`), never the set handed in.
    const wide = pairFixture('admit-w', 55);
    const capped = await rules.wordingCandidates({
      pairs: { train: fold.train, heldout: wide.pairs }, population: { surface: 'chat' },
      complete: sideJudge(new Map([...fold.side, ...wide.side]), { qOriginal: 1, qNeutral: 0 }),
      model: null, computedAt: '2026-11-19T00:00:00.000Z',
    });
    assert.equal(capped.kept.length, 1, JSON.stringify(capped.reasons));
    assert.equal(wide.pairs.length, 55, 'precondition: 55 held-out pairs were handed in');
    assert.equal(capped.kept[0].basis.support.pairs, 40, 'the judged sample size, not the 55 handed in');
    assert.equal(capped.kept[0].basis.support.decided, 40);
  });

  it('one failed batch costs one retry; a batch that fails twice is an incomplete judgment', async () => {
    const fixture = pairFixture('retry', 40);
    const base = sideJudge(fixture.side, { qOriginal: 1, qNeutral: 0 });
    const clean = await profile.judgeStatement({ statement: STATEMENT, pairs: fixture.pairs, complete: base });
    assert.equal(clean.ok, true);
    assert.equal(clean.incomplete, false);
    assert.equal(clean.calls, 4, '40 pairs = 80 sentences = 4 batches of 20');

    let once = 0;
    const flaky = async (messages) => { once += 1; if (once === 2) throw new Error('stub transport failure'); return base(messages); };
    const retried = await profile.judgeStatement({ statement: STATEMENT, pairs: fixture.pairs, complete: flaky });
    assert.deepEqual({ ...retried, calls: 0 }, { ...clean, calls: 0 }, 'a retried batch changes nothing but the call count');
    assert.equal(retried.calls, clean.calls + 1);

    let twice = 0;
    const stuck = async (messages) => {
      twice += 1;
      if (twice === 2 || twice === 3) throw new Error('stub transport failure');
      return base(messages);
    };
    const incomplete = await profile.judgeStatement({ statement: STATEMENT, pairs: fixture.pairs, complete: stuck });
    assert.equal(incomplete.incomplete, true);
    assert.equal(incomplete.ok, false);
    assert.equal(incomplete.reason, 'judge_incomplete');
    assert.equal(incomplete.decided, 0, 'an incomplete judgment is never a verdict');
  });

  it('an incomplete judge admits nothing and changes no stored rule', async () => {
    const fold = foldFixture('incomplete', { foldB: 44 });
    const heldout = pairFixture('incomplete-h', 40);
    const good = sideJudge(new Map([...fold.side, ...heldout.side]), { qOriginal: 1, qNeutral: 0 });

    // call 1 is the propose; calls 2 and 3 are the first fold-B batch and its one retry.
    let n = 0;
    const twice = async (messages) => { n += 1; if (n === 2 || n === 3) throw new Error('stub transport failure'); return good(messages); };
    const wording = await rules.wordingCandidates({
      pairs: { train: fold.train, heldout: heldout.pairs }, population: { surface: 'chat' },
      complete: twice, model: null, computedAt: '2026-11-19T00:00:00.000Z',
    });
    assert.equal(wording.kept.length, 0, JSON.stringify(wording.reasons));
    assert.equal(wording.reasons.judge_incomplete, 1, 'the failed judgment is counted by code');

    const facade = memoryNotes({ status: 'active' });
    let m = 0;
    const twiceAgain = async (messages) => { m += 1; if (m === 2 || m === 3) throw new Error('stub transport failure'); return good(messages); };
    const reverified = await rules.reverifyWordingRules({
      surface: 'chat', heldout: heldout.pairs, complete: twiceAgain, notes: facade, log: { log() {} },
    });
    assert.equal(reverified.incomplete, 1);
    assert.equal(reverified.flipped, 0);
    assert.deepEqual(facade.writes, [], 'an incomplete judgment writes nothing');
    assert.equal(facade.state.get('rule-1'), 'active');
  });

  it('a rule\'s state changes only on a confirmed majority of three passes', async () => {
    const fixture = pairFixture('majority', 40);
    const judge = (verdicts) => scriptedJudge(fixture.side, verdicts);

    // First judgment fails, the two confirmations pass: 1 of 3 -> the active rule stays active.
    const staysActive = memoryNotes({ status: 'active' });
    const stays = await rules.reverifyWordingRules({
      surface: 'chat', heldout: fixture.pairs, complete: judge(['fail', 'pass', 'pass']), notes: staysActive, log: { log() {} },
    });
    assert.deepEqual(staysActive.writes, [], 'one failing judgment is not enough to hide a rule');
    assert.equal(stays.flipped, 0);
    assert.equal(stays.shown, 1, 'the rule ends active');

    // Three failing judgments: 3 of 3 -> disputed.
    const hidden = memoryNotes({ status: 'active' });
    const hiddenResult = await rules.reverifyWordingRules({
      surface: 'chat', heldout: fixture.pairs, complete: judge(['fail', 'fail', 'fail']), notes: hidden, log: { log() {} },
    });
    assert.deepEqual(hidden.writes, [{ id: 'rule-1', shown: false }]);
    assert.equal(hiddenResult.flipped, 1);
    assert.equal(hiddenResult.not_shown, 1);

    // Disputed, two of three pass -> active.
    const shown = memoryNotes({ status: 'disputed' });
    const shownResult = await rules.reverifyWordingRules({
      surface: 'chat', heldout: fixture.pairs, complete: judge(['pass', 'fail', 'pass']), notes: shown, log: { log() {} },
    });
    assert.deepEqual(shown.writes, [{ id: 'rule-1', shown: true }]);
    assert.equal(shownResult.flipped, 1);

    // Disputed, one of three passes -> stays disputed.
    const stillHidden = memoryNotes({ status: 'disputed' });
    const stillHiddenResult = await rules.reverifyWordingRules({
      surface: 'chat', heldout: fixture.pairs, complete: judge(['pass', 'fail', 'fail']), notes: stillHidden, log: { log() {} },
    });
    assert.deepEqual(stillHidden.writes, []);
    assert.equal(stillHiddenResult.flipped, 0);
    assert.equal(stillHiddenResult.not_shown, 1);
  });

  it('admission is a test against chance (300 seeded trials per case)', async () => {
    const fold = foldFixture('sim', { foldB: 40 });
    const heldout = pairFixture('sim-h', 40);
    const both = new Map([...fold.side, ...heldout.side]);
    const admittedIn = async (trial, qOriginal, qNeutral) => {
      const complete = sideJudge(both, { qOriginal, qNeutral, seed: 100000 + trial });
      const result = await rules.wordingCandidates({
        pairs: { train: fold.train, heldout: heldout.pairs }, population: { surface: 'chat' },
        complete, model: null, computedAt: '2026-11-19T00:00:00.000Z',
      });
      return result.kept.length;
    };

    let mostlyNo = 0;
    for (let trial = 0; trial < 300; trial += 1) mostlyNo += await admittedIn(trial, 0.05, 0.05);
    assert.equal(mostlyNo, 0, 'a control statement no sentence can show is never admitted');

    let coin = 0;
    for (let trial = 0; trial < 300; trial += 1) coin += await admittedIn(trial, 0.5, 0.5);
    assert.ok(coin <= 3, `a coin judge admitted ${coin} of 300 control statements`);

    let trueStatement = 0;
    for (let trial = 0; trial < 300; trial += 1) trueStatement += await admittedIn(trial, 0.8, 0.2);
    assert.ok(trueStatement >= 285, `a true statement was admitted ${trueStatement} of 300 times`);
  });

  it('50 re-verification rounds never hide a true rule on one bad judgment', async () => {
    const fixture = pairFixture('sim4', 40);
    const heldout = fixture.pairs;
    const realJudge = profile.judgeStatement;
    const observed = [];
    profile.judgeStatement = async (args) => {
      const result = await realJudge(args);
      observed.push(result);
      return result;
    };
    let firstFailed = 0;
    let hidden = 0;
    let activeAtEnd = 0;
    try {
      for (let trial = 0; trial < 100; trial += 1) {
        const facade = memoryNotes({ status: 'active' });
        for (let round = 0; round < 50; round += 1) {
          observed.length = 0;
          const before = facade.state.get('rule-1');
          const complete = sideJudge(fixture.side, { qOriginal: 0.7, qNeutral: 0.3, seed: 300000 + (trial * 50) + round });
          await rules.reverifyWordingRules({ surface: 'chat', heldout, complete, notes: facade, log: { log() {} } });
          const first = observed[0];
          if (before === 'active' && first && !first.incomplete && first.ok === false) {
            firstFailed += 1;
            if (facade.state.get('rule-1') === 'disputed') hidden += 1;
          }
        }
        if (facade.state.get('rule-1') === 'active') activeAtEnd += 1;
      }
    } finally {
      profile.judgeStatement = realJudge;
    }
    assert.ok(hidden * 2 < firstFailed, `rounds that hid the rule (${hidden}) are fewer than half of the rounds whose first judgment failed (${firstFailed})`);
    assert.ok(activeAtEnd >= 95, `the true rule is active after round 50 in ${activeAtEnd} of 100 trials`);
  });

  it('a flaky transport never flips a rule without two complete judgments', async () => {
    const fixture = pairFixture('sim5', 40);
    const heldout = fixture.pairs;
    const realJudge = profile.judgeStatement;
    const observed = [];
    profile.judgeStatement = async (args) => {
      const result = await realJudge(args);
      observed.push(result);
      return result;
    };
    let anyIncomplete = false;
    let flips = 0;
    try {
      for (let trial = 0; trial < 100; trial += 1) {
        const facade = memoryNotes({ status: 'active' });
        for (let round = 0; round < 10; round += 1) {
          observed.length = 0;
          const before = facade.state.get('rule-1');
          const complete = sideJudge(fixture.side, {
            qOriginal: 0.7, qNeutral: 0.3, seed: 900000 + (trial * 10) + round, failRate: 0.3,
          });
          await rules.reverifyWordingRules({ surface: 'chat', heldout, complete, notes: facade, log: { log() {} } });
          if (observed.some((result) => result.incomplete)) anyIncomplete = true;
          const after = facade.state.get('rule-1');
          if (after !== before) {
            flips += 1;
            const completeNew = observed.filter((result) => !result.incomplete && result.ok === (after === 'active')).length;
            assert.ok(completeNew >= 2, `a flip needs 2 of 3 complete judgments for the new state (got ${completeNew})`);
          }
        }
      }
    } finally {
      profile.judgeStatement = realJudge;
    }
    assert.equal(anyIncomplete, true, 'a 30% call failure rate makes at least one judgment incomplete');
    assert.ok(flips > 0, 'the flaky judge still flips when two complete judgments agree');
  });

  it('the run record holds the wording reason codes and no statement text', async () => {
    const fold = foldFixture('wording', { foldB: 60 });
    const heldout = pairFixture('wording-h', 40);
    const insertPair = (pair, split) => brain.insertMemory({
      source: 'memda-writing',
      memory_type: 'writing_pair',
      source_id: pair.id,
      content: pair.original,
      timestamp: '2026-10-01T00:00:00.000Z',
      metadata: JSON.stringify({
        surface: 'chat', register: 'message', neutral: pair.neutral, origin: 'synthetic', split, fp_rank: 1,
        revoked_at: null, source_memory_id: null, built_with: { model: null, prompt_sha: writingPairs.promptSha() },
      }),
    });
    for (const pair of fold.train) insertPair(pair, 'train');
    for (const pair of heldout.pairs) insertPair(pair, 'heldout');

    // Every prompt the run can send: the table, the maintain decision, the proposal, the judge.
    const good = sideJudge(new Map([...fold.side, ...heldout.side]), { qOriginal: 1, qNeutral: 0 });
    const complete = async (messages) => {
      const content = String(messages[0].content);
      if (content.includes('CANDIDATES:')) return '[]';
      if (content.includes('TABLE:')) return '[]';
      return good(messages);
    };
    const freshKv = new Map();
    const record = await rules.refreshWritingRules({
      db: brain.getDb(), complete,
      kvStore: { getKv: (key) => (freshKv.has(key) ? freshKv.get(key) : null), setKv: (key, value) => freshKv.set(key, value) },
      nowIso: '2026-11-19T00:00:00.000Z', log: { log() {}, warn() {}, error() {} }, deps: RUN_DEPS,
    });

    const chat = record.surfaces.chat;
    assert.equal(chat.outcome, 'ok');
    assert.deepEqual(Object.keys(chat.wording_reasons).sort(), [...rules.WORDING_REASONS].sort());
    for (const [code, count] of Object.entries(chat.wording_reasons)) {
      assert.equal(typeof count, 'number', `${code} is a count`);
      assert.ok(count >= 0, `${code} is never negative`);
    }
    assert.equal(typeof chat.flipped, 'number');
    assert.equal(typeof chat.incomplete, 'number');
    const text = JSON.stringify(record);
    assert.equal(text.includes(STATEMENT), false, 'no statement text in the record');
    assert.equal(text.includes('wording original'), false, 'no pair text in the record');
  });

  // ── fixes from the lead review of the first diff ───────────────────────────────────────────────
  it('a store that refuses the write is not counted as a flip', async () => {
    const fixture = pairFixture('refused-write', 40);
    const refusing = memoryNotes({ status: 'active' });
    refusing.setShown = () => ({ ok: false, reason: 'invalid_basis' });

    const result = await rules.reverifyWordingRules({
      surface: 'chat', heldout: fixture.pairs,
      complete: scriptedJudge(fixture.side, ['fail', 'fail', 'fail']), notes: refusing, log: { log() {} },
    });
    assert.equal(result.flipped, 0, 'a refused write did not change the rule');
    assert.equal(result.shown, 1, 'the rule is still counted under the state it has');
    assert.equal(result.not_shown, 0);
    assert.equal(refusing.state.get('rule-1'), 'active', 'the rule keeps the state the store left it in');
  });

  it('a rewritten rule stores the judge\'s own proof through the real verifyStatementAgainst', async () => {
    const fixture = pairFixture('merged-proof', 55);
    const first = await notes.writeSummarized({ summary: 'Prefer the concrete noun in a sentence.', surface: 'email', basis: wordingBasis({ surface: 'email' }) });
    const second = await notes.writeSummarized({ summary: 'Avoid stacked clauses in a sentence.', surface: 'email', basis: wordingBasis({ surface: 'email' }) });
    assert.equal(first.ok && second.ok, true, JSON.stringify([first, second]));

    const mergeDecision = makeComplete({
      maintain: JSON.stringify([{
        candidate: 1, op: 'merge', targets: [first.id, second.id],
        summary: 'Write one clause at a time, in a sentence.', how_to_apply: null,
      }]),
    });
    // No `verifyStatement` stub: the engine's own `_verifyRewrite` runs `verifyStatementAgainst`, which
    // runs `judgeStatement`, against the yes/no stub below.
    const judge = sideJudge(fixture.side, { qOriginal: 1, qNeutral: 0 });
    const complete = async (messages, options) => (
      String(messages[0].content).includes('CANDIDATES:') ? mergeDecision(messages, options) : judge(messages, options)
    );
    const merged = await rules.maintainRules({
      db: brain.getDb(), surface: 'email', complete,
      notes, table: [], heldout: fixture.pairs,
      nowIso: '2026-12-01T00:00:00.000Z', log: { warn() {} },
      candidates: [{ summary: 'Write one clause at a time, in a sentence.', how_to_apply: null, basis: wordingBasis({ surface: 'email' }) }],
    });
    assert.equal(merged.ops.merge, 1, JSON.stringify(merged.failed));
    assert.equal(merged.rejected, 0);

    const learned = notes.listWritingNotes({ surface: 'email', statuses: ['active'] }).notes
      .find((note) => note.summary === 'Write one clause at a time, in a sentence.');
    assert.ok(learned, 'the rewritten rule is stored');
    assert.equal(learned.basis.kind, 'wording');
    assert.equal(learned.basis.support.sample, 'heldout');
    assert.equal(learned.basis.support.method, 'single_sentence');
    assert.equal(learned.basis.support.supports, 40);
    assert.ok(learned.basis.support.wilson_low > 0.5, `the judge's own Wilson bound (got ${learned.basis.support.wilson_low})`);
    assert.equal(learned.basis.support.value, 1);
    assert.equal(learned.basis.support.decided, 40);
    assert.equal(learned.basis.support.pairs, 40, 'the judged sample, not the 55 pairs handed in');
    assert.deepEqual(learned.basis.merged_from, [first.id, second.id]);
  });

  it('an incomplete judge leaves a rewritten rule\'s text alone', async () => {
    const fixture = pairFixture('incomplete-merge', 40);
    const first = await notes.writeSummarized({ summary: 'Keep the first clause short.', surface: 'document', basis: wordingBasis({ surface: 'document' }) });
    const second = await notes.writeSummarized({ summary: 'Keep the second clause short.', surface: 'document', basis: wordingBasis({ surface: 'document' }) });
    assert.equal(first.ok && second.ok, true, JSON.stringify([first, second]));
    const before = knowledgeFingerprint();

    const mergeDecision = makeComplete({
      maintain: JSON.stringify([{
        candidate: 1, op: 'merge', targets: [first.id, second.id],
        summary: 'Write one short clause at a time.', how_to_apply: null,
      }]),
    });
    // The FIRST judge batch throws twice: the judgment is incomplete and is never a verdict.
    const good = sideJudge(fixture.side, { qOriginal: 1, qNeutral: 0 });
    let n = 0;
    const flaky = async (messages, options) => {
      const content = String(messages[0].content);
      if (content.includes('CANDIDATES:')) return mergeDecision(messages, options);
      n += 1;
      if (n === 1 || n === 2) throw new Error('stub transport failure');
      return good(messages);
    };
    const merged = await rules.maintainRules({
      db: brain.getDb(), surface: 'document', complete: flaky, notes, table: [], heldout: fixture.pairs,
      nowIso: '2026-12-02T00:00:00.000Z', log: { warn() {} },
      candidates: [{ summary: 'Write one short clause at a time.', how_to_apply: null, basis: wordingBasis({ surface: 'document' }) }],
    });
    assert.equal(merged.ops.merge, 0, 'an incomplete judgment is not a verdict');
    assert.equal(merged.rejected, 1);
    assert.equal(knowledgeFingerprint(), before, 'the rules keep their text and their state');
    const texts = notes.listWritingNotes({ surface: 'document', statuses: ['active'] }).notes.map((note) => note.summary);
    assert.equal(texts.includes('Write one short clause at a time.'), false, 'the rewrite never reached the store');
  });

  // ── The job's own evaluation is per surface and includes the
  // surface's rules. Every stub below is in memory; no test here makes a real call or touches a port.
  //
  // The product's ONE rule renderer is `memory/writing-rules-render.js` (moved out of
  // writing-pack.js): the job hands the eval VIEWS, and the eval renders through this same module.
  const { renderedWritingRules, DEFAULT_BUDGET } = require('../memory/writing-rules-render');
  const render = (ruleNotes) => renderedWritingRules(ruleNotes, { budget: DEFAULT_BUDGET }).join('\n');

  function freshKv() {
    const map = new Map();
    return { getKv: (key) => (map.has(key) ? map.get(key) : null), setKv: (key, value) => map.set(key, value) };
  }

  /** Capture every `runEval` argument; the reply is a value or a function of those arguments. */
  function capturingEval(reply) {
    const calls = [];
    const fn = async (args) => {
      calls.push(args);
      return typeof reply === 'function' ? reply(args) : reply;
    };
    fn.calls = calls;
    return fn;
  }

  // The serve gate is a SECOND `runEval` call per surface, on `split:'validation'`
  // and with no `n`. A reply function answers both calls: the gate's validation verdict and the
  // recorded held-out one. `SERVE_OK` passes the chrF rule, so the gate serves the learned rules.
  const SERVE_OK = { gate: 'pass', n: 6, available: 6, delta_profile_vs_pairs: { mean: 1, ci95: [0.5, 1.5] } };
  const bySplit = (heldout, validation = SERVE_OK) => (
    (args) => (args.split === 'validation' ? validation : heldout)
  );

  /** One stored-rule view in the shape the renderer and `maintainRules` read. */
  function ruleRow(id, summary, { surface = 'chat', status = 'active' } = {}) {
    return {
      id, surface, status, summary, how_to_apply: null, origin: 'summarized', revision: 1,
      key: `writing/${surface}/wording/${id}`,
      basis: {
        kind: 'wording',
        population: { surface, rows: 200, from: '2026-10-01', to: '2026-11-01', excluded_agent_drafted: 0, exclusion: 'exemplar_only' },
        support: { value: 0.9, decided: 40, pairs: 40 }, model: null, computed_at: '2026-10-01T00:00:00.000Z',
      },
    };
  }

  /**
   * A hermetic in-memory `notes` facade holding its own rows: a run over it writes nothing to the
   * shared brain, so two runs with the same corpus differ in nothing but the evaluation stub.
   */
  function memoryRuleStore(initial = []) {
    const rows = new Map();
    let seq = 0;
    for (const note of initial) rows.set(note.id, { ...note });
    return {
      rows,
      listWritingNotes: ({ surface, statuses }) => ({
        ok: true,
        notes: [...rows.values()].filter((note) => statuses.includes(note.status)
          && (note.surface === surface || note.surface === 'all')),
      }),
      writeSummarized: ({ summary, how_to_apply = null, surface, basis }) => {
        seq += 1;
        const id = `mem-${seq}`;
        rows.set(id, { id, surface, status: 'active', summary, how_to_apply, origin: 'summarized', revision: 1, key: `writing/${surface}/wording/${id}`, basis });
        return { ok: true, id, changed: true };
      },
      updateSummarized: ({ id, summary, how_to_apply = null, basis }) => {
        const row = rows.get(id);
        if (!row) return { ok: false, reason: 'not_found' };
        rows.set(id, { ...row, summary, how_to_apply, basis, revision: (row.revision || 0) + 1 });
        return { ok: true, id, changed: true };
      },
      supersedeInto: (ids, targetId) => {
        for (const id of ids) { const row = rows.get(id); if (row) rows.set(id, { ...row, status: 'superseded' }); }
        return { ok: true, id: targetId, changed: true };
      },
      setShown: (id, shown) => {
        const row = rows.get(id);
        if (!row) return { ok: false, reason: 'not_found' };
        rows.set(id, { ...row, status: shown ? 'active' : 'disputed' });
        return { ok: true, changed: true };
      },
    };
  }

  /** A run over a store, with a per-run kv so the surface always runs; inject `kvStore` to inspect it. */
  function runWith({
    store, runEval, complete = async () => '[]', judgeComplete = async () => '[]',
    nowIso = '2026-11-21T00:00:00.000Z', kvStore = freshKv(),
  }) {
    return rules.refreshWritingRules({
      db: brain.getDb(), complete, kvStore, nowIso,
      log: { log() {}, warn() {}, error() {} }, notes: store, deps: { runEval, judgeComplete },
    });
  }

  it('the evaluation is handed the surface and the renderer\'s own profile of its active rules', async () => {
    reseedChat(CHAT, 'eval-a');
    const store = memoryRuleStore([
      ruleRow('rule-a', 'Prefer the concrete noun in a sentence.'),
      ruleRow('rule-b', 'Keep the first clause short.'),
      ruleRow('rule-d', 'Never start with a subordinate clause.', { status: 'disputed' }),
    ]);
    const capture = capturingEval(bySplit(
      { n: 50, gate: 'pass', delta_pairs_vs_neutral: { mean: 0.1, ci95: [0.05, 0.2] }, delta_profile_vs_pairs: { mean: 0.2, ci95: [0.1, 0.3] } },
    ));
    await runWith({ store, runEval: capture });

    // The serve gate is a validation-split run and passes no `n`.
    const gate = capture.calls.find((entry) => entry.surface === 'chat' && entry.split === 'validation');
    assert.ok(gate, 'the serve gate scored the chat surface\'s validation split');
    assert.equal('n' in gate, false, 'the gate scores every validation item, so it passes no `n`');

    const call = capture.calls.find((entry) => entry.surface === 'chat' && entry.split !== 'validation');
    assert.ok(call, 'the chat surface was evaluated');
    assert.equal('n' in call, false, 'the recorded eval passes no `n`');
    assert.equal('k' in call, false, '`k` is omitted — runEval defaults to the pack\'s PACK_K');
    assert.equal(call.seed, 1);
    const shown = store.listWritingNotes({ surface: 'chat', statuses: ['active'] }).notes;
    assert.equal(shown.length, 2, 'the disputed rule is not active');
    const rendered = render(call.profileRules);
    assert.equal(rendered, render(shown),
      'the profile is the product renderer\'s own lines over the store\'s active notes — never a second ordering');
    assert.equal(rendered.includes('Prefer the concrete noun in a sentence.'), true);
    assert.equal(rendered.includes('Keep the first clause short.'), true);
    assert.equal(rendered.includes('Never start with a subordinate clause.'), false, 'a disputed rule is not in the profile');

    // No active rule: the call carries neither `profile` nor `profileRules`.
    const bare = capturingEval({ n: 50, gate: 'fail' });
    await runWith({ store: memoryRuleStore([]), runEval: bare });
    const bareCall = bare.calls.find((entry) => entry.surface === 'chat' && entry.split !== 'validation');
    assert.ok(bareCall, 'the chat surface was evaluated');
    assert.equal('profile' in bareCall, false, 'no active rule, no profile key');
    assert.deepEqual(bareCall.profileRules, [], 'the views are empty, so the eval renders nothing');
  });

  it('the record holds the evaluation as numbers; a throwing evaluator is a code, not a verdict', async () => {
    reseedChat(CHAT, 'eval-b');
    const summary = 'Prefer the concrete noun in a sentence.';
    const capture = capturingEval(bySplit(
      { n: 42, gate: 'pass', delta_pairs_vs_neutral: { mean: 0.11, ci95: [0.01, 0.21], n_required: 341, short_by: 299 }, delta_profile_vs_pairs: { mean: 0.22, ci95: [0.12, 0.32], n_required: 18, short_by: 0 } },
    ));
    const record = await runWith({ store: memoryRuleStore([ruleRow('rule-a', summary)]), runEval: capture });

    const entry = record.surfaces.chat.eval;
    // The record gains the voice axis's labels and the pairs arm's noise share — numbers and
    // labels only, never any text. The record adds `served`: whether learned rules were measured too.
    assert.deepEqual(Object.keys(entry).sort(),
      ['gate', 'n', 'noise_share', 'pairs_vs_neutral', 'rules', 'rules_vs_pairs', 'served', 'voice']);
    assert.equal(entry.n, 42);
    assert.equal(entry.rules, 1);
    assert.equal(entry.served, true, 'the serve gate served the learned rule, so it was measured');
    assert.deepEqual(entry.pairs_vs_neutral, { mean: 0.11, ci95: [0.01, 0.21], n_required: 341, short_by: 299 });
    assert.deepEqual(entry.rules_vs_pairs, { mean: 0.22, ci95: [0.12, 0.32], n_required: 18, short_by: 0 });
    assert.deepEqual(entry.voice, { judge: null, verdict: null }, 'a verdict with no voice axis records nulls, not words');
    assert.equal(entry.noise_share, null, 'a verdict with no variance records null');
    assert.equal(entry.gate, 'pass');
    // A verdict that DOES carry the axis is recorded by its labels and its number.
    const voiced = await runWith({
      store: memoryRuleStore([ruleRow('rule-a', summary)]),
      runEval: capturingEval(bySplit({
        n: 42, gate: 'pass',
        delta_pairs_vs_neutral: { mean: 0.11, ci95: [0.01, 0.21] },
        variance: { pairs: { noise_share: 0.25 } },
        axes: { voice: { judge: 'valid', profile_vs_pairs: { verdict: 'better' } } },
      })),
    });
    assert.deepEqual(voiced.surfaces.chat.eval.voice, { judge: 'valid', verdict: 'better' });
    assert.equal(voiced.surfaces.chat.eval.noise_share, 0.25);
    assert.equal(JSON.stringify(record).includes(summary), false, 'the record holds numbers, never a rule text');

    // With no active rule there is no profile, so no rules-vs-pairs delta is claimed (nothing served).
    const withoutRules = await runWith({ store: memoryRuleStore([]), runEval: capturingEval({ n: 7, gate: 'fail' }) });
    assert.equal(withoutRules.surfaces.chat.eval.rules, 0);
    assert.equal(withoutRules.surfaces.chat.eval.served, false);
    assert.equal(withoutRules.surfaces.chat.eval.rules_vs_pairs, null);
    assert.equal(withoutRules.surfaces.chat.eval.gate, 'fail');

    // A throwing evaluator is a short code and nothing else, and the run itself is unharmed.
    const boom = capturingEval(() => { throw Object.assign(new Error('no transport'), { code: 'Provider Down!' }); });
    const boomRecord = await runWith({ store: memoryRuleStore([ruleRow('rule-a', summary)]), runEval: boom });
    assert.deepEqual(boomRecord.surfaces.chat.eval, { error: 'providerdown' });
    assert.equal(boomRecord.surfaces.chat.outcome, 'ok', 'a failed evaluation never fails the run');
  });

  it('the evaluation gates nothing — a hostile verdict leaves the same notes as a favourable one', async () => {
    reseedChat(CHAT, 'eval-c');
    const summarize = JSON.stringify([{ measure: 'words', summary: 'Aim for 3 words.', how_to_apply: 'Keep it short.' }]);
    const maintain = JSON.stringify([{ candidate: 1, op: 'add', targets: [], summary: 'Aim for 3 words.', how_to_apply: 'Keep it short.' }]);
    // The proposal and the judge stand down (nothing is admitted there), so the run's ONE write is the
    // measure rule the maintenance step adds — a real note write to compare the two verdicts under.
    const complete = async (messages) => {
      const content = String(messages[0].content);
      if (content.includes('CANDIDATES:')) return maintain;
      if (content.includes('TABLE:')) return summarize;
      return '[]';
    };
    const base = { n: 50, delta_pairs_vs_neutral: { mean: 0.1, ci95: [0.05, 0.2] } };

    const hostileStore = memoryRuleStore([]);
    const hostile = await runWith({
      store: hostileStore, complete, nowIso: '2026-11-22T00:00:00.000Z',
      runEval: capturingEval(bySplit({ ...base, gate: 'fail', delta_profile_vs_pairs: { mean: -50, ci95: [-60, -40] } })),
    });
    const helpfulStore = memoryRuleStore([]);
    const helpful = await runWith({
      store: helpfulStore, complete, nowIso: '2026-11-22T00:00:00.000Z',
      runEval: capturingEval(bySplit({ ...base, gate: 'pass', delta_profile_vs_pairs: { mean: 50, ci95: [40, 60] } })),
    });

    // The verdicts really were opposite, and they reached the record.
    assert.equal(hostile.surfaces.chat.eval.gate, 'fail');
    assert.deepEqual(hostile.surfaces.chat.eval.rules_vs_pairs, { mean: -50, ci95: [-60, -40], n_required: null, short_by: null });
    assert.equal(helpful.surfaces.chat.eval.gate, 'pass');
    assert.deepEqual(helpful.surfaces.chat.eval.rules_vs_pairs, { mean: 50, ci95: [40, 60], n_required: null, short_by: null });
    assert.equal(hostile.surfaces.chat.ops.add, 1, 'the run really wrote a rule');

    // ... and the notes are identical: status, summary and basis every one.
    const hostileNotes = [...hostileStore.rows.values()];
    const helpfulNotes = [...helpfulStore.rows.values()];
    assert.equal(hostileNotes.length, 1, 'one rule was added');
    assert.deepEqual(hostileNotes, helpfulNotes, 'the evaluation changed no note\'s status, summary or basis');
  });

  it('the evaluation sees the rules this run leaves, not the ones it started with', async () => {
    // Only this test's pairs, so the judge stub below knows every sentence it is shown.
    brain.getDb().prepare("DELETE FROM memories WHERE source = 'memda-writing' AND memory_type = 'writing_pair'").run();
    const fold = foldFixture('fresh-rules', { foldB: 60 });
    const heldout = pairFixture('fresh-rules-h', 40);
    const insertPair = (pair, split) => brain.insertMemory({
      source: 'memda-writing', memory_type: 'writing_pair', source_id: pair.id, content: pair.original,
      timestamp: '2026-10-02T00:00:00.000Z',
      metadata: JSON.stringify({
        surface: 'chat', register: 'message', neutral: pair.neutral, origin: 'synthetic', split, fp_rank: 1,
        revoked_at: null, source_memory_id: null, built_with: { model: null, prompt_sha: writingPairs.promptSha() },
      }),
    });
    for (const pair of fold.train) insertPair(pair, 'train');
    for (const pair of heldout.pairs) insertPair(pair, 'heldout');

    const judge = sideJudge(new Map([...fold.side, ...heldout.side]), { qOriginal: 1, qNeutral: 0 });
    const complete = async (messages) => {
      const content = String(messages[0].content);
      if (content.includes('CANDIDATES:')) {
        // The maintenance step keeps the statement this run's judge just admitted.
        return JSON.stringify([{ candidate: 1, op: 'add', targets: [], summary: STATEMENT, how_to_apply: null }]);
      }
      if (content.includes('TABLE:')) return '[]';
      return judge(messages);
    };
    const capture = capturingEval(bySplit(
      { n: 50, gate: 'pass', delta_pairs_vs_neutral: { mean: 0.1, ci95: [0.05, 0.2] }, delta_profile_vs_pairs: { mean: 0.2, ci95: [0.1, 0.3] } },
    ));
    const record = await runWith({ store: notes, runEval: capture, complete, nowIso: '2026-11-23T00:00:00.000Z' });

    assert.ok(record.surfaces.chat.ops.add >= 1, `the run admitted a rule (${JSON.stringify(record.surfaces.chat.ops)})`);
    const call = capture.calls.find((entry) => entry.surface === 'chat' && entry.split !== 'validation');
    assert.ok(call, 'the chat surface was evaluated');
    assert.equal(render(call.profileRules).includes(STATEMENT), true, 'the rule THIS run admitted is in the profile it was scored with');
    const stored = notes.listWritingNotes({ surface: 'chat', statuses: ['active'] }).notes;
    assert.equal(stored.some((note) => note.summary === STATEMENT), true);
    assert.equal(render(call.profileRules), render(stored));
  });

  it('the serve gate writes writing-rules:serve through the kv write owner; a throw keeps the last record', async () => {
    reseedChat(CHAT, 'serve-gate');
    const serve = require('../memory/writing-serve');
    const store = memoryRuleStore([ruleRow('rule-a', 'Prefer the concrete noun in a sentence.')]);

    // The job must write the record through the injected kvStore's `setKv` (the write owner), never a
    // raw `kv_store` INSERT on the read handle. Spy on the write and keep the backing store to read back.
    const backing = freshKv();
    const writes = [];
    const kv = { getKv: backing.getKv, setKv: (key, value) => { writes.push(key); backing.setKv(key, value); } };

    const capture = capturingEval(bySplit(
      { n: 3, gate: 'pass', delta_profile_vs_pairs: { mean: 0.1, ci95: [0.01, 0.2] } },
    ));
    const record = await runWith({ store, runEval: capture, kvStore: kv });

    // The gate ran on the validation split, with no `n`, on the LEARNED rules only.
    const gate = capture.calls.find((entry) => entry.surface === 'chat' && entry.split === 'validation');
    assert.ok(gate, 'the serve gate scored the validation split');
    assert.equal('n' in gate, false, 'the gate passes no `n`');
    assert.equal((render(gate.profileRules).match(/\(you said/g) || []).length, 0, 'the gate scores the learned rules, not the stated ones');
    assert.equal(render(gate.profileRules).includes('(learned from'), true, 'the gate profile carries the learned rule');

    // Fix (write owner): the record went through `setKv`, and the raw read handle holds NO serve row.
    assert.ok(writes.includes(serve.SERVE_KEY), 'the serve record was written through the kvStore write owner');
    assert.equal(
      brain.getDb().prepare('SELECT value FROM kv_store WHERE key = ?').get(serve.SERVE_KEY),
      undefined,
      'the job never writes the serve record with a raw kv_store INSERT',
    );

    const written = JSON.parse(backing.getKv(serve.SERVE_KEY)).chat;
    assert.equal(written.serve, true, 'the chrF rule passed, so the learned rule is served');
    assert.equal(written.basis, 'chrf', 'the stub judge never decides, so the chrF rule is the basis');
    assert.equal(written.rules, 1);
    assert.equal(typeof written.rules_fp, 'string');
    assert.equal(written.rules_fp.length, 64, 'a sha256 hex fingerprint');
    assert.equal(JSON.stringify(written).includes('Prefer the concrete noun'), false, 'numbers and labels only');
    // The run record carries the summary beside `eval`.
    assert.deepEqual(record.surfaces.chat.serve, { serve: true, basis: 'chrf', n: 6, n_required: null });

    // A throwing gate writes nothing and is reported as a code; the previous record stands. The
    // fresh kv (no input checkpoint) makes the surface run again, and it is pre-seeded with the record
    // run 1 wrote, so the throw is proved to leave that record byte-identical.
    const boomKv = freshKv();
    boomKv.setKv(serve.SERVE_KEY, JSON.stringify({ chat: written }));
    const boom = capturingEval(() => { throw Object.assign(new Error('no transport'), { code: 'Gate Down!' }); });
    const boomRecord = await runWith({ store, runEval: boom, kvStore: boomKv });
    assert.deepEqual(boomRecord.surfaces.chat.serve, { error: 'gatedown' });
    assert.deepEqual(JSON.parse(boomKv.getKv(serve.SERVE_KEY)).chat, written, 'the previous serve record stands');
    assert.equal(boomRecord.surfaces.chat.outcome, 'ok', 'a failed gate never fails the run');
  });

  // Fix: the engine's prompt shows `candidate.text`, but the job's
  // candidates carry their words in `summary`, so every CANDIDATES line arrived blank and the model
  // decided blind. These two pin the text the model is shown and the free twin step it costs.
  it('the maintain prompt carries each candidate\'s own text', async () => {
    const complete = makeComplete({ maintain: '[]' });
    const result = await rules.maintainRules({
      db: brain.getDb(), surface: 'chat', complete, notes, table: [], heldout: [],
      nowIso: '2026-07-01T00:00:00.000Z', log: { warn() {} },
      // The exact-twin shortcut (engine step a) is off, so the maintain prompt is always built here.
      sameText: () => false,
      candidates: [{ summary: 'Prefer the concrete noun.', how_to_apply: null, basis: wordingBasis() }],
    });
    const maintainPrompt = complete.calls.find((content) => content.includes('CANDIDATES:'));
    assert.ok(maintainPrompt, 'the maintain call was made');
    const line = maintainPrompt.split('\n').find((row) => row.startsWith('{"candidate":'));
    assert.deepEqual(JSON.parse(line), { candidate: 1, text: 'Prefer the concrete noun.' });
    assert.equal(result.rejected, 1, 'the empty decision is one rejected keep, by the caller\'s words');
  });

  it('a verbatim duplicate is kept by the engine\'s free step with no model call', async () => {
    const stored = await notes.writeSummarized({ summary: 'Prefer the plain declarative.', surface: 'chat', basis: wordingBasis() });
    assert.equal(stored.ok, true, JSON.stringify(stored));
    const complete = makeComplete({ maintain: '[]' });
    const result = await rules.maintainRules({
      db: brain.getDb(), surface: 'chat', complete, notes, table: [], heldout: [],
      nowIso: '2026-07-02T00:00:00.000Z', log: { warn() {} },
      candidates: [{ summary: 'Prefer the plain declarative.', how_to_apply: null, basis: wordingBasis() }],
    });
    assert.equal(result.ops.keep, 1, 'the twin candidate is kept');
    assert.equal(result.rejected, 0);
    assert.equal(complete.calls.length, 0, 'a verbatim twin costs no model call');
  });
});

// ------------------------------------------------------------------------------------------------
// Each writing seam hands the role resolver the brain MODULE, never the raw sqlite handle.

describe('the writing-rules and writing-profile seams pass the brain module', () => {
  const modelRoles = require('../llm/model-roles');

  it('writing-rules defaultComplete calls completeForRole with the brain module', async () => {
    const seen = [];
    const orig = modelRoles.completeForRole;
    modelRoles.completeForRole = async (opts) => { seen.push(opts); return { content: 'ok', model: 'stub' }; };
    try {
      const rawHandle = { prepare: () => { throw new Error('the resolver must not touch the raw handle'); } };
      const seam = rules.defaultComplete({ brainDb: rawHandle });
      await seam([{ role: 'user', content: 'hi' }], { maxTokens: 10 });
    } finally { modelRoles.completeForRole = orig; }
    assert.equal(seen.length, 1, 'one role call');
    assert.equal(seen[0].task, 'writing-profile');
    assert.equal(typeof seen[0].brain?.getModelDefault, 'function', 'the brain module is the resolver argument');
    assert.equal(seen[0].brain?.prepare, undefined, 'the raw handle is not passed to the resolver');
  });

  it('writing-profile defaultComplete calls completeForRole with the brain module', async () => {
    const profile = require('../memory/writing-profile');
    const seen = [];
    const orig = modelRoles.completeForRole;
    modelRoles.completeForRole = async (opts) => { seen.push(opts); return { content: 'ok', model: 'stub' }; };
    try {
      const rawHandle = { prepare: () => { throw new Error('the resolver must not touch the raw handle'); } };
      const seam = profile.defaultComplete({ brainDb: rawHandle });
      await seam([{ role: 'user', content: 'hi' }], { maxTokens: 10 });
    } finally { modelRoles.completeForRole = orig; }
    assert.equal(seen.length, 1, 'one role call');
    assert.equal(seen[0].task, 'writing-profile');
    assert.equal(typeof seen[0].brain?.getModelDefault, 'function', 'the brain module is the resolver argument');
    assert.equal(seen[0].brain?.prepare, undefined, 'the raw handle is not passed to the resolver');
  });
});
