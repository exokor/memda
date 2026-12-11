'use strict';

// ONE writing measure rule per measure.
//
// Why it matters: a measure rule used to be keyed by the SET of measures the model chose to
// group, so a regrouping run wrote new keys and the old rules stayed active — two active rules could
// quote one measure, and `sameTable` needed 9-of-9 coverage to stop a repeated model call.
// Gives a measure rule the identity the DATA has (its one measure), re-proves every live rule
// against today's table with NO model call, asks only about the measures nothing holds, and retires a
// legacy grouped rule once all its measures are held.
//
// Everything runs through the REAL store and the REAL job over the sanctioned isolated-brain fixture
// (tests/helpers/temp-brain-db.js cloneDb). The model is ALWAYS a stub: no test here makes a real
// call, opens a port or touches the live brain. Fixture text is made up, and no test bounds a
// duration.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const { brainWrite } = require('../loops/brain-write');
const writing = require('../brain/agent-memory-writing');
const { derivedKey, measureKey } = require('../brain/agent-memory-writing');
const rules = require('../memory/writing-rules');
const measureRules = require('../memory/writing-measure-rules');
const profile = require('../memory/writing-profile');
const { WRITING_MEASURES, measureTable } = require('../lib/writing-measures');

const ROWS = 61; // >= MIN_CORPUS_ROWS (50), so every surface clears the data floor
const POPULATION_ROWS = 2000;
const SILENT = { log() {}, warn() {}, error() {} };
const RUN_DEPS = {
  runEval: async () => ({ n: 50, gate: 'pass', delta_pairs_vs_neutral: { mean: 0.1, ci95: [0, 1] } }),
};

// The ONE write seam the tool and the job use (the facade never opens its own connection).
const notes = writing.createWritingNotes({ brain, commit: (options) => brainWrite('commitAgentMemory', options) });

let testDir = null;

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────
function seedChat(texts, ts) {
  brain.getDb().prepare(
    "DELETE FROM memories WHERE source = 'slack' AND memory_type = 'message_sent'",
  ).run();
  for (let index = 0; index < texts.length; index += 1) {
    brain.insertMemory({ source: 'slack', memory_type: 'message_sent', content: texts[index], timestamp: ts });
  }
}

/** A corpus of `ROWS` identical rows of `text`, and the table the job will compute for it. */
function corpusOf(text, ts) {
  const texts = Array(ROWS).fill(text);
  seedChat(texts, ts);
  return measureTable(texts);
}

function rowOf(table, name) {
  const row = table.find((candidate) => candidate.name === name);
  assert.ok(row, `precondition: the table has a ${name} row`);
  return row;
}

function measureBasis(surface, measures, { rows = POPULATION_ROWS } = {}) {
  return {
    kind: 'measure',
    population: {
      surface, rows, from: '2025-01-01', to: '2026-03-01', excluded_agent_drafted: 0, exclusion: 'exemplar_only',
    },
    measures,
    model: null,
    computed_at: '2026-03-01T00:00:00.000Z',
  };
}

/** Every writing rule is dropped (with its status transitions nulled first), so one test's store is
 *  not another test's input. Deleting rows is what rule-host-hygiene.test.js already does here. */
function resetWriting() {
  const db = brain.getDb();
  const where = "extraction_method = 'agent-memory'"
    + " AND json_extract(metadata_json,'$.agent_memory.type') = 'writing'";
  db.exec(`UPDATE knowledge SET superseded_by = NULL WHERE ${where}`);
  db.exec(`DELETE FROM knowledge WHERE ${where}`);
}

function knowledgeFingerprint() {
  return brain.getDb().prepare('SELECT id, status, superseded_by, metadata_json FROM knowledge ORDER BY id').all()
    .map((row) => `${row.id}|${row.status}|${row.superseded_by}|${row.metadata_json}`).join('\n');
}

function kvOf(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getKv: (key) => (map.has(key) ? map.get(key) : null),
    setKv: (key, value) => map.set(key, value),
  };
}

/** The model stub: the measure call, the maintenance call and anything else are told apart by their
 *  section, and every call is recorded. An unexpected call is answered with `[]` (never a throw —
 *  a throw would only hide which prompt was sent). */
function stubComplete({ summarize, maintain = '[]' } = {}) {
  const calls = [];
  const fn = async (messages) => {
    const content = String(messages && messages[0] ? messages[0].content : '');
    calls.push(content);
    if (content.includes('CANDIDATES:')) return typeof maintain === 'function' ? maintain(content) : maintain;
    if (content.includes('TABLE:')) return typeof summarize === 'function' ? summarize(content) : summarize;
    return '[]';
  };
  fn.calls = calls;
  return fn;
}

/** The `ASK: [...]` list the run sent, as the array the model saw. */
function askedOf(content) {
  const text = String(content);
  const at = text.lastIndexOf('\n\nASK: ');
  return at === -1 ? null : JSON.parse(text.slice(at + 7));
}

// Numeral-free prose, so any row proves it whatever the corpus. A numeral IS allowed when the basis
// holds it — the population rows, a p10/p50/p90, or a numeral inside a basis measure's own NAME (a
// `colons_per_100w` rule may say "per 100 words"); the tests that pin that name-backed case call the
// module directly, or write such a rule for the one measure it belongs to.
const TEXTS = [
  'Keep it plain.', 'Keep it even.', 'Vary the length a little.', 'Rarely stack marks.',
  'Keep the dashes few.', 'Keep the quotes few.', 'Keep it one block.', 'Keep the bullets few.',
  'Keep the lines short.',
];

/** A valid reply for every asked measure: a text with NO numeral, so any row proves it. */
function replyFor(ask, advice = null) {
  return JSON.stringify(ask.map((name) => ({
    measure: name, summary: TEXTS[WRITING_MEASURES.indexOf(name) % TEXTS.length], how_to_apply: advice,
  })));
}

// A numeral no row, no population count and no measure name holds, so a rule that carries it is
// refused `number_not_in_basis` and its measure is DECLINED at today's row.
const BAD_NUMERAL = 777;

/** The stub reply for `ask`: a valid numeral-free rule for every measure EXCEPT those in `refused`,
 *  which quote {@link BAD_NUMERAL} — so they are refused and their measure is declined. */
function replyRefusing(ask, refused, advice = null) {
  const refusedSet = new Set(refused);
  return JSON.stringify(ask.map((name) => ({
    measure: name,
    summary: refusedSet.has(name)
      ? `Use no more than ${BAD_NUMERAL} marks.`
      : TEXTS[WRITING_MEASURES.indexOf(name) % TEXTS.length],
    how_to_apply: advice,
  })));
}

/** Write one live legacy grouped rule for `names` and return its id. */
async function seedLegacyChatRule(summary, names, table) {
  const written = await notes.writeSummarized({
    surface: 'chat', summary, how_to_apply: null, basis: measureBasis('chat', names.map((name) => rowOf(table, name))),
  });
  assert.equal(written.ok, true, JSON.stringify(written));
  return written.id;
}

/** The live id quoting each measure, asserting no measure is quoted by two active rules. */
function quotedOnce(surface = 'chat') {
  const quoted = new Map();
  for (const note of notes.listWritingNotes({ surface, statuses: ['active'] }).notes) {
    for (const measure of note.basis.measures) {
      assert.equal(quoted.has(measure.name), false, `${measure.name} is quoted by two active rules`);
      quoted.set(measure.name, note.id);
    }
  }
  return quoted;
}

/** The engine's own op grammar: every pending candidate is an `add` (the job writes the candidate's
 *  own words for an add — memory/note-maintenance.js step). */
function addEveryPending(content) {
  const indices = [...String(content).matchAll(/"candidate":(\d+)/g)].map((match) => Number(match[1]));
  return JSON.stringify(indices.map((candidate) => ({
    candidate, op: 'add', targets: [], summary: '', how_to_apply: '',
  })));
}

function runJob({ complete, kv, nowIso }) {
  return rules.refreshWritingRules({
    db: brain.getDb(), complete, kvStore: kv, nowIso, log: SILENT, deps: RUN_DEPS, notes,
  });
}

function activeRules(surface = 'chat') {
  return notes.listWritingNotes({ surface, statuses: ['active'] }).notes;
}

function summarizingCalls(complete) {
  return complete.calls.filter((content) => content.includes('TABLE:') && content.includes('ASK: '));
}

describe('one writing measure rule per measure', () => {
  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-measure-rules-'));
    cloneDb(testDir);
    brain.setOwner('name', 'Test User');
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  });

  // ── One rule per measure ──────────────────────────────────────────────────────────────────────────────────────
  it('one rule per measure, keyed by that measure; an unasked measure and a repeat are refused', async () => {
    resetWriting();
    const table = corpusOf('alpha beta gamma delta', '2026-03-01T00:00:00.000Z');
    const population = measureBasis('chat', []).population;
    const ask = ['words', 'sentences'];
    let calls = 0;
    const complete = async () => {
      calls += 1;
      return JSON.stringify([
        { measure: 'words', summary: 'Keep words steady.', how_to_apply: 'Count them.' },
        { measure: 'words', summary: 'A second rule for one measure.', how_to_apply: null },
        { measure: 'nope', summary: 'A rule for no asked measure.', how_to_apply: null },
        { measure: 'sentences', summary: 'Quote 999 words.', how_to_apply: null },
      ]);
    };
    const result = await measureRules.measureCandidates({
      table, surface: 'chat', population, complete, model: null, computedAt: '2026-03-02T00:00:00.000Z', ask,
    });

    assert.equal(calls, 1, 'one model call per run, however many measures are asked');
    assert.equal(result.kept.length, 1, 'only the asked measure with a provable text survives');
    assert.equal(result.kept[0].measure, 'words');
    assert.equal(result.kept[0].basis.measures.length, 1, 'exactly one row in basis.measures');
    assert.deepEqual(result.kept[0].basis.measures[0], rowOf(table, 'words'), 'the basis is that one row');
    assert.equal(derivedKey('chat', result.kept[0].basis, result.kept[0].summary), 'writing/chat/measure/words');
    assert.equal(measureKey('chat', ['words']), 'writing/chat/measure/words', 'the key of one name');
    assert.equal(result.rejected, 3);
    assert.deepEqual(result.reasons, {
      measure_not_asked: 1, duplicate_measure: 1, invalid_basis: 0,
      number_not_in_basis: 1, too_few_rows: 0, unparseable: 0,
    });
    assert.deepEqual(result.declined, ['sentences'], 'asked, no valid rule — declined at today\'s row');

    // Nothing asked: no call at all. An unreadable reply is NOT a verdict — it declines nothing.
    const quiet = await measureRules.measureCandidates({
      table, surface: 'chat', population, complete: async () => { throw new Error('must not be called'); },
      model: null, computedAt: '2026-03-02T00:00:00.000Z', ask: [],
    });
    assert.deepEqual(quiet.kept, []);
    assert.deepEqual(quiet.declined, []);
    const unparseable = await measureRules.measureCandidates({
      table, surface: 'chat', population, complete: async () => 'not json at all',
      model: null, computedAt: '2026-03-02T00:00:00.000Z', ask: ['words'],
    });
    assert.equal(unparseable.reasons.unparseable, 1);
    assert.deepEqual(unparseable.declined, [], 'an unreadable reply says nothing about any measure');

    // The same shape through the real job: every stored rule is one measure, under its own key.
    resetWriting();
    const completeJob = stubComplete({ summarize: (content) => replyFor(askedOf(content)), maintain: addEveryPending });
    await runJob({ complete: completeJob, kv: kvOf(), nowIso: '2026-03-03T00:00:00.000Z' });
    const stored = activeRules();
    assert.equal(stored.length, WRITING_MEASURES.length, 'one rule per asked measure');
    for (const note of stored) {
      assert.equal(note.basis.measures.length, 1, `${note.key} holds exactly one measure`);
      assert.equal(note.key, measureKey('chat', [note.basis.measures[0].name]));
    }
  });

  // ── The prompt and ASK ──────────────────────────────────────────────────────────────────────────────────────
  it('the prompt is verbatim and ASK is exactly the open measures in WRITING_MEASURES order', async () => {
    const table = corpusOf('alpha beta gamma delta', '2026-03-01T00:00:00.000Z');
    const VERBATIM = 'The table measures how one person writes one kind of text. For each measure it gives the 10th '
      + 'percentile, the median and the 90th percentile over their own texts. For each measure named in '
      + 'ASK, write at most one short rule a writer should follow to match this person, about that '
      + 'measure only. Skip a measure when no rule would help a writer. Use only numbers from that '
      + "measure's row. Return ONLY JSON: [{\"measure\": string, \"summary\": string, \"how_to_apply\": string}].";
    assert.equal(measureRules.SUMMARIZE_PROMPT, VERBATIM, 'the prompt is the exact intended text');
    assert.deepEqual(measureRules.summarizeMessages(table, 'chat', ['words']), [{
      role: 'user',
      content: `${VERBATIM}\n\nSURFACE: chat\n\nTABLE:\n${JSON.stringify(table)}\n\nASK: ["words"]`,
    }]);

    // No stored rule and nothing declined: every measure is open, in the frozen order.
    resetWriting();
    const first = stubComplete({
      summarize: (content) => replyFor(askedOf(content).filter((name) => name === 'words')),
      maintain: addEveryPending,
    });
    await runJob({ complete: first, kv: kvOf(), nowIso: '2026-03-04T00:00:00.000Z' });
    assert.deepEqual(askedOf(summarizingCalls(first)[0]), [...WRITING_MEASURES]);

    // The words rule is now held; a fresh kv (no declined map) asks exactly the other eight, in order.
    const second = stubComplete({ summarize: '[]' });
    await runJob({ complete: second, kv: kvOf(), nowIso: '2026-03-05T00:00:00.000Z' });
    const asked = askedOf(summarizingCalls(second)[0]);
    assert.deepEqual(asked, WRITING_MEASURES.filter((name) => name !== 'words'));
    assert.deepEqual(asked, [...asked].sort((a, b) => WRITING_MEASURES.indexOf(a) - WRITING_MEASURES.indexOf(b)));
  });

  // ── No call when every measure is held or declined ──────────────────────────────────────────────────────────────────────────────────────
  it('with every measure held, or declined at today\'s numbers, the run makes no call and writes nothing', async () => {
    resetWriting();
    corpusOf('alpha beta gamma delta', '2026-03-01T00:00:00.000Z');

    // (i) every measure held after the first run.
    const kv = kvOf();
    const first = stubComplete({ summarize: (content) => replyFor(askedOf(content)), maintain: addEveryPending });
    const firstRecord = await runJob({ complete: first, kv, nowIso: '2026-03-06T00:00:00.000Z' });
    assert.equal(summarizingCalls(first).length, 1);
    assert.equal(firstRecord.surfaces.chat.measure.asked, WRITING_MEASURES.length);
    assert.equal(firstRecord.surfaces.chat.measure.held, 0, 'nothing held before the first write');

    const before = knowledgeFingerprint();
    const second = stubComplete({ summarize: () => { throw new Error('a held measure must not be asked'); } });
    const heldRecord = await runJob({ complete: second, kv: kvOf(), nowIso: '2026-03-07T00:00:00.000Z' });
    assert.equal(second.calls.length, 0, 'no model call at all');
    assert.equal(heldRecord.surfaces.chat.outcome, 'ok');
    assert.equal(heldRecord.surfaces.chat.measure.held, WRITING_MEASURES.length);
    assert.equal(heldRecord.surfaces.chat.measure.asked, 0);
    assert.equal(knowledgeFingerprint(), before, 'nothing was written');

    // (ii) every measure declined at today's row (the map run 1 wrote), same corpus.
    resetWriting();
    corpusOf('alpha beta gamma delta', '2026-03-01T00:00:00.000Z');
    const plainKv = kvOf();
    const declines = stubComplete({ summarize: '[]' });
    await runJob({ complete: declines, kv: plainKv, nowIso: '2026-03-08T00:00:00.000Z' });
    const declined = JSON.parse(plainKv.getKv(`${rules.DECLINED_PREFIX}chat`));
    assert.equal(Object.keys(declined).length, WRITING_MEASURES.length, 'every asked measure was declined');

    const beforeDeclined = knowledgeFingerprint();
    const again = stubComplete({ summarize: () => { throw new Error('a declined measure must not be asked'); } });
    const againRecord = await runJob({
      complete: again, kv: kvOf({ [`${rules.DECLINED_PREFIX}chat`]: JSON.stringify(declined) }),
      nowIso: '2026-03-09T00:00:00.000Z',
    });
    assert.equal(again.calls.length, 0, 'no model call for a declined measure at the same numbers');
    assert.equal(againRecord.surfaces.chat.measure.asked, 0);
    assert.equal(knowledgeFingerprint(), beforeDeclined, 'nothing was written');
  });

  // ── From the live shape ──────────────────────────────────────────────────────────────────────────────────────
  it('from the live shape, one run ends with nine single-measure rules and the grouped legacy rules retired', async () => {
    resetWriting();
    const TEXT = 'alpha beta gamma delta';
    const table = corpusOf(TEXT, '2026-03-01T00:00:00.000Z');
    const R = (name) => rowOf(table, name);
    // The live shape: five chat rules, four of them grouped by the model. Only the grouped ones count as
    // LEGACY — the words rule already holds exactly one measure, so it is kept as it is.
    const legacySpec = [
      ['Keep the message short.', ['words']],
      ['Keep the sentences short.', ['sentences', 'words_per_sentence']],
      ['Do not stack marks.', ['colons_per_100w', 'exclamations_per_100w']],
      ['Rarely dash or quote.', ['em_dashes', 'quotes']],
      ['Keep it one block.', ['blocks', 'bullet_lines']],
    ];
    const legacy = [];
    for (const [summary, names] of legacySpec) {
      const written = await notes.writeSummarized({
        surface: 'chat', summary, how_to_apply: null, basis: measureBasis('chat', names.map(R)),
      });
      assert.equal(written.ok, true, JSON.stringify(written));
      legacy.push({ id: written.id, summary, names, key: measureKey('chat', names) });
    }
    assert.deepEqual(legacy.map((rule) => rule.key), [
      'writing/chat/measure/words',
      'writing/chat/measure/sentences+words_per_sentence',
      'writing/chat/measure/colons_per_100w+exclamations_per_100w',
      'writing/chat/measure/em_dashes+quotes',
      'writing/chat/measure/blocks+bullet_lines',
    ]);

    const kv = kvOf();
    const complete = stubComplete({ summarize: (content) => replyFor(askedOf(content)), maintain: addEveryPending });
    const record = await runJob({ complete, kv, nowIso: '2026-03-10T00:00:00.000Z' });

    assert.equal(record.surfaces.chat.measure.held, 1, 'the words rule already holds its measure');
    assert.equal(record.surfaces.chat.measure.asked, WRITING_MEASURES.length - 1, 'the other eight are open');
    assert.equal(record.surfaces.chat.measure.legacy_superseded, 4, 'retired the four grouped rules');

    const active = activeRules();
    assert.equal(active.length, WRITING_MEASURES.length, 'nine active single-measure rules');
    const quoted = new Map();
    for (const note of active) {
      assert.equal(note.basis.measures.length, 1);
      const name = note.basis.measures[0].name;
      assert.equal(note.key, `writing/chat/measure/${name}`);
      assert.equal(quoted.has(name), false, `${name} is quoted by exactly one active rule`);
      quoted.set(name, note.id);
    }
    assert.deepEqual([...quoted.keys()].sort(), [...WRITING_MEASURES].sort());

    // Each grouped legacy row points at the held rule of its first measure in sorted order; the
    // single-measure words rule is not legacy and is left exactly where it was.
    const successor = (names) => quoted.get([...names].sort()[0]);
    for (const rule of legacy) {
      const row = brain.getKnowledge(rule.id);
      if (rule.names.length === 1) {
        assert.equal(row.status, 'active', 'a rule that already quotes one measure is not touched');
        assert.equal(row.superseded_by, null);
        continue;
      }
      assert.equal(row.status, 'superseded', `${rule.key} was retired`);
      assert.equal(row.superseded_by, successor(rule.names), `${rule.key} -> ${[...rule.names].sort()[0]}`);
    }

    // A second run with a different stub: every measure is held at today's numbers, so no call at all.
    const before = knowledgeFingerprint();
    const second = stubComplete({ summarize: () => { throw new Error('every measure is held'); } });
    const secondRecord = await runJob({ complete: second, kv: kvOf(), nowIso: '2026-03-11T00:00:00.000Z' });
    assert.equal(second.calls.length, 0, 'all held: no summarizing call');
    assert.equal(secondRecord.surfaces.chat.measure.asked, 0);
    assert.equal(knowledgeFingerprint(), before, 'no write');
  });

  // ── Direct add ─────────────────────────────────────────────────
  it('a single-measure candidate whose text duplicates a legacy grouped rule is ADDED, not kept', async () => {
    resetWriting();
    const table = corpusOf('alpha beta gamma delta', '2026-03-01T00:00:00.000Z');
    const R = (name) => rowOf(table, name);
    // The text the summarize step will propose for `quotes` (replyFor → TEXTS[index]); make that exact
    // text a LIVE legacy GROUPED rule's summary, so a text-based "keep" would strand the quotes measure
    // (it would be neither held nor declined).
    const collidingText = TEXTS[WRITING_MEASURES.indexOf('quotes')];
    assert.equal(collidingText, 'Keep it one block.');
    const collider = await notes.writeSummarized({
      surface: 'chat', summary: collidingText, how_to_apply: null,
      basis: measureBasis('chat', [R('blocks'), R('bullet_lines')]),
    });
    assert.equal(collider.ok, true, JSON.stringify(collider));
    // A legacy grouped rule that CANNOT settle while `quotes` is unheld: it quotes quotes + em_dashes.
    const strander = await notes.writeSummarized({
      surface: 'chat', summary: 'Rarely dash or quote.', how_to_apply: null,
      basis: measureBasis('chat', [R('em_dashes'), R('quotes')]),
    });
    assert.equal(strander.ok, true, JSON.stringify(strander));

    // A maintenance stub that THROWS: a single-measure candidate must never reach the maintenance model.
    const complete = stubComplete({
      summarize: (content) => replyFor(askedOf(content)),
      maintain: () => { throw new Error('a single-measure candidate must not reach the maintenance model'); },
    });
    const record = await runJob({ complete, kv: kvOf(), nowIso: '2026-03-11T00:00:00.000Z' });

    assert.equal(complete.calls.filter((content) => content.includes('CANDIDATES:')).length, 0,
      'no maintenance model call: the measure path is code');
    const quotes = activeRules().filter((note) => note.key === 'writing/chat/measure/quotes');
    assert.equal(quotes.length, 1, 'the quotes measure gets its own rule (not "kept" against another rule)');
    assert.equal(quotes[0].summary, collidingText, 'added with its own text, byte-identical to the legacy rule');
    assert.equal(brain.getKnowledge(collider.id).status, 'superseded', 'the colliding legacy rule is retired');
    assert.equal(brain.getKnowledge(strander.id).status, 'superseded',
      'the legacy rule whose quotes measure is now held settles in the same run');
    assert.equal(record.surfaces.chat.measure.legacy_superseded, 2);
  });

  // ── Today's numbers as a new revision ──────────────────────────────────────────────────────────────────────────────────────
  it('a rule whose text quotes no numeral gets today\'s numbers as a new revision', async () => {
    resetWriting();
    const before = corpusOf('alpha beta gamma delta', '2026-03-01T00:00:00.000Z');
    const written = await notes.writeSummarized({
      surface: 'chat', summary: 'Keep the length steady.', how_to_apply: null,
      basis: measureBasis('chat', [rowOf(before, 'words')]),
    });
    assert.equal(written.ok, true, JSON.stringify(written));

    // The corpus moves: the words row is now 7,7,7 while the stored text quotes no numeral.
    const today = corpusOf('alpha beta gamma delta epsilon zeta eta', '2026-03-12T00:00:00.000Z');
    assert.notDeepEqual(rowOf(today, 'words'), rowOf(before, 'words'), 'precondition: the row moved');
    const record = await runJob({ complete: stubComplete({ summarize: '[]' }), kv: kvOf(), nowIso: '2026-03-13T00:00:00.000Z' });

    assert.equal(record.surfaces.chat.measure.refreshed, 1);
    assert.equal(record.surfaces.chat.measure.hidden, 0);
    const active = activeRules().filter((note) => note.key === 'writing/chat/measure/words');
    assert.equal(active.length, 1, 'still one key, one live row');
    assert.equal(active[0].revision, 2, 'a new revision, not a second rule');
    assert.equal(active[0].summary, 'Keep the length steady.', 'the text is unchanged');
    assert.deepEqual(active[0].basis.measures, [rowOf(today, 'words')], 'wrote today\'s row');
    assert.equal(active[0].basis.computed_at, '2026-03-13T00:00:00.000Z');
    assert.equal(brain.getKnowledge(written.id).status, 'superseded');
    assert.equal(brain.getKnowledge(written.id).superseded_by, active[0].id);
  });

  it('a rule whose quoted numeral left today\'s row is hidden, and comes back when the row holds it', async () => {
    resetWriting();
    // Three words per row, so the stored text's `3` IS backed by the row it was written against.
    const before = corpusOf('alpha beta gamma', '2026-03-01T00:00:00.000Z');
    assert.equal(rowOf(before, 'words').p50, 3, 'precondition: the row the rule was proved against');
    const written = await notes.writeSummarized({
      surface: 'chat', summary: 'Aim for 3 words.', how_to_apply: null,
      basis: measureBasis('chat', [rowOf(before, 'words')]),
    });
    assert.equal(written.ok, true, JSON.stringify(written));

    // Today's words row is 4: the stored text's `3` is no longer backed by the basis.
    corpusOf('alpha beta gamma delta', '2026-03-14T00:00:00.000Z');
    const hidden = await runJob({ complete: stubComplete({ summarize: '[]' }), kv: kvOf(), nowIso: '2026-03-15T00:00:00.000Z' });
    assert.equal(hidden.surfaces.chat.measure.hidden, 1);
    assert.equal(hidden.surfaces.chat.measure.refreshed, 0);
    assert.equal(brain.getKnowledge(written.id).status, 'disputed', 'hidden, kept, never deleted');
    assert.equal(activeRules().some((note) => note.id === written.id), false);

    // The row moves back: the disputed rule holds again and is shown before anything else happens.
    corpusOf('alpha beta gamma', '2026-03-16T00:00:00.000Z');
    const back = stubComplete({ summarize: '[]' });
    const shown = await runJob({ complete: back, kv: kvOf(), nowIso: '2026-03-17T00:00:00.000Z' });
    assert.equal(shown.surfaces.chat.measure.shown, 1);
    assert.equal(shown.surfaces.chat.measure.held, 1, 'a shown rule that holds is held');
    assert.equal(brain.getKnowledge(written.id).status, 'active', 'the same row is served again');
    const served = activeRules().find((note) => note.id === written.id);
    assert.ok(served, 'precondition: the shown rule is the active one');
    assert.equal(served.revision, 1, 'nothing was rewritten: its numbers already hold');
    assert.equal(askedOf(summarizingCalls(back)[0]).includes('words'), false, 'a held measure is not asked about');
  });

  // ── A disputed measure ──────────────────────────────────────────────────────────────────────────────────────
  it('a candidate for a disputed measure shows then updates it; a refused update re-hides it', async () => {
    resetWriting();
    // Three words per row: the disputed rule's text quotes `3`, so today's wider row leaves it unproved.
    const before = corpusOf('alpha beta gamma', '2026-03-01T00:00:00.000Z');
    const written = await notes.writeSummarized({
      surface: 'chat', summary: 'Aim for 3 words.', how_to_apply: null,
      basis: measureBasis('chat', [rowOf(before, 'words')]),
    });
    assert.equal(written.ok, true, JSON.stringify(written));
    assert.equal(notes.setShown(written.id, false).ok, true);

    // Today's words row is 4, so the disputed rule does not hold and its measure is open.
    const today = corpusOf('alpha beta gamma delta', '2026-03-18T00:00:00.000Z');
    const complete = stubComplete({
      summarize: (content) => replyFor(askedOf(content).filter((name) => name === 'words'), 'Count them.'),
      maintain: addEveryPending,
    });
    const record = await runJob({ complete, kv: kvOf(), nowIso: '2026-03-19T00:00:00.000Z' });

    // Shows nothing here (the twin FAILS re-proof, so it is not held); the show is the failing twin
    // path's own, and its effect is the update below: the store refuses a correction of a non-active
    // row, so a revision written onto this row is the proof the show happened.
    assert.equal(record.surfaces.chat.measure.shown, 0, 'no show: the twin does not re-prove');
    assert.equal(record.surfaces.chat.failed.count, 0, 'nothing was refused');
    assert.equal(record.surfaces.chat.ops.update, 1);
    assert.equal(record.surfaces.chat.ops.add, 0);
    const words = activeRules().filter((note) => note.key === 'writing/chat/measure/words');
    assert.equal(words.length, 1, 'one key, never a second rule');
    assert.equal(words[0].revision, 2, 'the update is a new revision of the same key');
    assert.equal(words[0].summary, TEXTS[WRITING_MEASURES.indexOf('words')]);
    assert.deepEqual(words[0].basis.measures, [rowOf(today, 'words')]);
    assert.equal(brain.getKnowledge(written.id).status, 'superseded');

    // The refusal half: the store refuses the update, so the twin goes back to disputed and the
    // refusal is counted under `failed` — never as an update.
    resetWriting();
    const again = corpusOf('alpha beta gamma', '2026-03-01T00:00:00.000Z');
    const disputed = await notes.writeSummarized({
      surface: 'chat', summary: TEXTS[WRITING_MEASURES.indexOf('words')], how_to_apply: null,
      basis: measureBasis('chat', [rowOf(again, 'words')]),
    });
    assert.equal(notes.setShown(disputed.id, false).ok, true, 'precondition: the twin is disputed');
    const todayAgain = corpusOf('alpha beta gamma delta', '2026-03-20T00:00:00.000Z');
    // Why the show has to come first: the store refuses a correction of a non-active row outright.
    const direct = await notes.updateSummarized({
      id: disputed.id, expected_revision: 1, summary: TEXTS[WRITING_MEASURES.indexOf('words')],
      how_to_apply: null, basis: measureBasis('chat', [rowOf(todayAgain, 'words')]),
    });
    assert.equal(direct.ok, false);
    assert.equal(direct.reason, 'not_active');
    assert.equal(brain.getKnowledge(disputed.id).status, 'disputed', 'the refusal changed nothing');
    const refusing = {
      listWritingNotes: (args) => notes.listWritingNotes(args),
      setShown: (id, shown) => notes.setShown(id, shown),
      updateSummarized: async () => ({ ok: false, reason: 'invalid_basis' }),
      writeSummarized: async () => ({ ok: false, reason: 'invalid_basis' }),
      supersedeInto: (ids, target) => notes.supersedeInto(ids, target),
    };
    const maintained = await rules.maintainRules({
      db: brain.getDb(), surface: 'chat', complete: stubComplete({}), notes: refusing,
      table: todayAgain, population: measureBasis('chat', []).population, nowIso: '2026-03-21T00:00:00.000Z',
      log: SILENT,
      candidates: [{
        measure: 'words', summary: TEXTS[WRITING_MEASURES.indexOf('words')], how_to_apply: null,
        basis: measureBasis('chat', [rowOf(todayAgain, 'words')]),
      }],
    });
    assert.equal(maintained.ops.update, 0, 'a refused write is not an update');
    assert.equal(maintained.failed.count, 1);
    assert.deepEqual(maintained.failed.codes, { invalid_basis: 1 });
    assert.equal(brain.getKnowledge(disputed.id).status, 'disputed', 'the refusal left it hidden');
  });

  // ── Declined measures ──────────────────────────────────────────────────────────────────────────────────────
  it('a declined measure is remembered at today\'s row and re-asked only when that row moves', async () => {
    resetWriting();
    const table = corpusOf('alpha beta gamma delta', '2026-03-01T00:00:00.000Z');
    const kv = kvOf();
    const first = stubComplete({
      summarize: (content) => replyFor(askedOf(content).filter((name) => name === 'words')),
      maintain: addEveryPending,
    });
    await runJob({ complete: first, kv, nowIso: '2026-03-22T00:00:00.000Z' });

    const declined = JSON.parse(kv.getKv(`${rules.DECLINED_PREFIX}chat`));
    for (const name of WRITING_MEASURES) {
      if (name === 'words') { assert.equal(name in declined, false, 'a measure that got a rule is not declined'); continue; }
      assert.deepEqual(declined[name], {
        p10: rowOf(table, name).p10, p50: rowOf(table, name).p50, p90: rowOf(table, name).p90,
      }, `${name} is declined at today's row`);
    }

    // Same corpus, fresh kv carrying the map: nothing but the not-yet-declined measures is asked.
    const sameCorpus = stubComplete({ summarize: '[]' });
    await runJob({
      complete: sameCorpus, kv: kvOf({ [`${rules.DECLINED_PREFIX}chat`]: JSON.stringify(declined) }),
      nowIso: '2026-03-23T00:00:00.000Z',
    });
    assert.equal(summarizingCalls(sameCorpus).length, 0, 'nothing is open at the same numbers');

    // A moved corpus re-opens exactly the measures whose row moved (the words rule is held).
    const moved = corpusOf('alpha beta gamma delta epsilon zeta eta', '2026-03-24T00:00:00.000Z');
    const changed = stubComplete({ summarize: '[]' });
    await runJob({
      complete: changed, kv: kvOf({ [`${rules.DECLINED_PREFIX}chat`]: JSON.stringify(declined) }),
      nowIso: '2026-03-25T00:00:00.000Z',
    });
    const expected = WRITING_MEASURES.filter((name) => name !== 'words').filter((name) => {
      const now = rowOf(moved, name);
      const was = declined[name];
      return !was || was.p10 !== now.p10 || was.p50 !== now.p50 || was.p90 !== now.p90;
    });
    assert.ok(expected.length > 0, 'precondition: the moved corpus changed at least one declined row');
    assert.deepEqual(askedOf(summarizingCalls(changed)[0]), expected);
  });

  // ── An unreadable reply is never a decline ───────────────────────────
  it('an unreadable reply declines nothing, and the same table asks the same measures again', async () => {
    resetWriting();
    corpusOf('alpha beta gamma delta', '2026-03-01T00:00:00.000Z');
    const kv = kvOf();
    const first = stubComplete({ summarize: () => 'not json at all' });
    const record = await runJob({ complete: first, kv, nowIso: '2026-03-30T00:00:00.000Z' });

    assert.equal(summarizingCalls(first).length, 1, 'the call happened');
    assert.equal(record.surfaces.chat.measure.reasons.unparseable, 1);
    assert.equal(record.surfaces.chat.measure.declined, 0, 'a garbled reply is not a verdict');
    assert.equal(kv.getKv(`${rules.DECLINED_PREFIX}chat`), JSON.stringify({}), 'the declined map is unchanged');
    assert.equal(activeRules().length, 0, 'nothing was written');

    // Same corpus, the (empty) map carried forward: every measure is asked again — one garbled reply
    // must not suppress eight measures until their rows move.
    const second = stubComplete({ summarize: () => 'not json at all' });
    await runJob({
      complete: second, kv: kvOf({ [`${rules.DECLINED_PREFIX}chat`]: JSON.stringify({}) }),
      nowIso: '2026-03-31T00:00:00.000Z',
    });
    assert.deepEqual(askedOf(summarizingCalls(second)[0]), [...WRITING_MEASURES],
      'the same measures, in the frozen order');
  });

  // ── A numeral in a basis measure's NAME is backed ────────────────────
  it('a rule for colons_per_100w may name "100 words" — the numeral is in the measure name', async () => {
    resetWriting();
    const table = corpusOf('alpha beta gamma delta', '2026-03-01T00:00:00.000Z');
    const row = rowOf(table, 'colons_per_100w');
    assert.deepEqual({ p10: row.p10, p50: row.p50, p90: row.p90 }, { p10: 0, p50: 0, p90: 0 },
      'precondition: the row holds no 100 — only the measure NAME does');
    const SUMMARY = 'Write no more than 100 words between colons.';

    // The module: the one measure asked, the rule kept, no `number_not_in_basis`.
    const kept = await measureRules.measureCandidates({
      table, surface: 'chat', population: measureBasis('chat', []).population, model: null,
      computedAt: '2026-04-01T00:00:00.000Z', ask: ['colons_per_100w'],
      complete: async () => JSON.stringify([
        { measure: 'colons_per_100w', summary: SUMMARY, how_to_apply: null },
      ]),
    });
    assert.equal(kept.reasons.number_not_in_basis, 0, JSON.stringify(kept.reasons));
    assert.equal(kept.kept.length, 1, JSON.stringify(kept));
    assert.deepEqual(kept.kept[0].basis.measures, [row]);
    assert.deepEqual(kept.declined, []);

    // And through the real job: the rule is written and active under its own key.
    const complete = stubComplete({
      summarize: (content) => {
        const ask = (askedOf(content) || []).filter((name) => name === 'colons_per_100w');
        return ask.length ? JSON.stringify([{ measure: 'colons_per_100w', summary: SUMMARY, how_to_apply: null }]) : '[]';
      },
      maintain: addEveryPending,
    });
    const record = await runJob({ complete, kv: kvOf(), nowIso: '2026-04-02T00:00:00.000Z' });
    assert.equal(record.surfaces.chat.measure.reasons.number_not_in_basis, 0);
    const stored = activeRules().filter((note) => note.key === 'writing/chat/measure/colons_per_100w');
    assert.equal(stored.length, 1, 'the rule is live');
    assert.equal(stored[0].summary, SUMMARY, 'the text kept its name-backed numeral');
    assert.equal(stored[0].basis.measures.length, 1);
  });

  // ── An owner-forgotten rule ──────────────────────────────────────────────────────────────────────────────────────
  it('a measure rule the owner forgot is not re-created, and the refusal counts owner_removed', async () => {
    resetWriting();
    corpusOf('alpha beta gamma delta', '2026-03-01T00:00:00.000Z');
    const kv = kvOf();
    const first = stubComplete({ summarize: (content) => replyFor(askedOf(content)), maintain: addEveryPending });
    await runJob({ complete: first, kv, nowIso: '2026-03-26T00:00:00.000Z' });

    const doomed = activeRules().find((note) => note.key === 'writing/chat/measure/words');
    assert.ok(doomed, 'precondition: the words rule was written');
    const forgotten = await notes.forgetWritingNote(doomed.id, { reason: 'owner removed this rule' });
    assert.equal(forgotten.ok, true, JSON.stringify(forgotten));
    assert.equal(brain.getKnowledge(doomed.id).status, 'retracted');

    // The corpus moves, so the run happens; only the forgotten measure is open.
    corpusOf('alpha beta gamma delta epsilon zeta eta', '2026-03-27T00:00:00.000Z');
    const second = stubComplete({ summarize: (content) => replyFor(askedOf(content)), maintain: addEveryPending });
    const record = await runJob({ complete: second, kv: kvOf(), nowIso: '2026-03-28T00:00:00.000Z' });

    assert.deepEqual(askedOf(summarizingCalls(second)[0]), ['words'], 'the still-held measures are not asked');
    assert.equal(record.surfaces.chat.ops.owner_removed >= 1, true, JSON.stringify(record.surfaces.chat.ops));
    assert.equal(record.surfaces.chat.ops.add, 0, 'the refused write is not an add');
    assert.equal(activeRules().some((note) => note.key === 'writing/chat/measure/words'), false, 'never re-created');
    for (const note of activeRules()) {
      assert.notEqual(note.id, doomed.id);
    }
  });

  // ── The run record ──────────────────────────────────────────────────────────────────────────────────────
  it('the run record carries the measure block as counts only', async () => {
    resetWriting();
    corpusOf('alpha beta gamma delta', '2026-03-01T00:00:00.000Z');
    const complete = stubComplete({ summarize: (content) => replyFor(askedOf(content)), maintain: addEveryPending });
    const record = await runJob({ complete, kv: kvOf(), nowIso: '2026-03-29T00:00:00.000Z' });

    const block = record.surfaces.chat.measure;
    assert.deepEqual(Object.keys(block).sort(), [
      'asked', 'declined', 'held', 'hidden', 'legacy_superseded', 'reasons', 'refreshed', 'shown',
    ]);
    assert.deepEqual(Object.keys(block.reasons).sort(), [...measureRules.MEASURE_REASONS].sort());
    for (const [key, value] of Object.entries(block)) {
      if (key === 'reasons') continue;
      assert.equal(typeof value, 'number', `${key} is a count`);
    }
    for (const [code, count] of Object.entries(block.reasons)) {
      assert.equal(typeof count, 'number', `${code} is a count`);
      assert.ok(count >= 0);
    }
    const text = JSON.stringify(record);
    assert.equal(TEXTS.some((rule) => text.includes(rule)), false, 'no rule text in the record');
    assert.equal(text.includes('alpha beta gamma'), false, 'no row text in the record');
    assert.equal('sameTable' in rules, false, 'the old gate is gone');
    assert.equal('liveMeasureTable' in rules, false, 'the old reader is gone');
  });

  // ── A legacy rule is retired once every measure it quotes is SETTLED ─────────────────────
  // The backfill case: the model's exclamation rule was refused, so
  // `exclamations_per_100w` was DECLINED beside a held `colons_per_100w` — and the grouped legacy
  // rule stayed, quoting the same measure as the new single rule (two active rules, one measure).
  it('a legacy rule with a declined measure beside a held one is superseded by the held rule', async () => {
    resetWriting();
    const table = corpusOf('alpha beta gamma delta', '2026-05-01T00:00:00.000Z');
    const legacyId = await seedLegacyChatRule('Do not stack marks.', ['colons_per_100w', 'exclamations_per_100w'], table);

    const complete = stubComplete({
      summarize: (content) => replyRefusing(askedOf(content), ['exclamations_per_100w']),
      maintain: addEveryPending,
    });
    const record = await runJob({ complete, kv: kvOf(), nowIso: '2026-05-02T00:00:00.000Z' });

    assert.equal(record.surfaces.chat.measure.reasons.number_not_in_basis, 1, 'the exclamation rule was refused');
    assert.equal(record.surfaces.chat.measure.legacy_superseded, 1, 'the partly covered legacy rule was retired');

    const legacyRow = brain.getKnowledge(legacyId);
    const successor = activeRules().find((note) => note.key === 'writing/chat/measure/colons_per_100w');
    assert.ok(successor, 'the held measure has a live single rule');
    assert.equal(legacyRow.status, 'superseded');
    assert.equal(legacyRow.superseded_by, successor.id, 'the successor is the HELD measure\'s rule');

    const quoted = quotedOnce();
    assert.equal(quoted.get('colons_per_100w'), successor.id, 'only the single rule quotes colons');
    assert.equal(quoted.has('exclamations_per_100w'), false, 'the declined measure has no rule');
  });

  it('an unparseable reply leaves the legacy rule active; a later settling reply retires it', async () => {
    resetWriting();
    const table = corpusOf('alpha beta gamma delta', '2026-05-01T00:00:00.000Z');
    const legacyId = await seedLegacyChatRule('Do not stack marks.', ['colons_per_100w', 'exclamations_per_100w'], table);

    const first = stubComplete({ summarize: () => 'not json at all' });
    const firstRecord = await runJob({ complete: first, kv: kvOf(), nowIso: '2026-05-03T00:00:00.000Z' });
    assert.equal(firstRecord.surfaces.chat.measure.declined, 0, 'a garbled reply declines nothing');
    assert.equal(firstRecord.surfaces.chat.measure.legacy_superseded, 0, 'nothing was settled');
    assert.equal(brain.getKnowledge(legacyId).status, 'active', 'the legacy rule stays for this run');
    assert.equal(brain.getKnowledge(legacyId).superseded_by, null);

    // A fresh kv, so the checkpoint does not make the run input_unchanged: the reply now holds
    // `colons_per_100w` and declines `exclamations_per_100w` at today's row — both measures settled.
    const second = stubComplete({
      summarize: (content) => replyRefusing(askedOf(content), ['exclamations_per_100w']),
      maintain: addEveryPending,
    });
    const secondRecord = await runJob({ complete: second, kv: kvOf(), nowIso: '2026-05-04T00:00:00.000Z' });
    assert.equal(secondRecord.surfaces.chat.measure.legacy_superseded, 1, 'both measures settled: retired');
    assert.equal(brain.getKnowledge(legacyId).status, 'superseded');
  });

  it('a legacy rule none of whose measures is held stays active, with no single rule for them', async () => {
    resetWriting();
    const table = corpusOf('alpha beta gamma delta', '2026-05-01T00:00:00.000Z');
    const legacyId = await seedLegacyChatRule('Do not stack marks.', ['colons_per_100w', 'exclamations_per_100w'], table);

    const complete = stubComplete({
      summarize: (content) => replyRefusing(askedOf(content), ['colons_per_100w', 'exclamations_per_100w']),
      maintain: addEveryPending,
    });
    const record = await runJob({ complete, kv: kvOf(), nowIso: '2026-05-05T00:00:00.000Z' });

    assert.equal(record.surfaces.chat.measure.reasons.number_not_in_basis, 2, 'both rules were refused');
    assert.equal(record.surfaces.chat.measure.legacy_superseded, 0, 'no held measure: nothing to retire into');
    assert.equal(brain.getKnowledge(legacyId).status, 'active');
    const keys = activeRules().map((note) => note.key);
    assert.equal(keys.includes('writing/chat/measure/colons_per_100w'), false);
    assert.equal(keys.includes('writing/chat/measure/exclamations_per_100w'), false);
    quotedOnce(); // no single rule quotes either measure, so no measure is quoted twice
  });

  it('when the first measure in sorted order is declined, the successor is the held one', async () => {
    resetWriting();
    const table = corpusOf('alpha beta gamma delta', '2026-05-01T00:00:00.000Z');
    const legacyId = await seedLegacyChatRule('Do not stack marks.', ['colons_per_100w', 'exclamations_per_100w'], table);

    const complete = stubComplete({
      summarize: (content) => replyRefusing(askedOf(content), ['colons_per_100w']),
      maintain: addEveryPending,
    });
    const record = await runJob({ complete, kv: kvOf(), nowIso: '2026-05-06T00:00:00.000Z' });

    assert.equal(record.surfaces.chat.measure.legacy_superseded, 1);
    const held = activeRules().find((note) => note.key === 'writing/chat/measure/exclamations_per_100w');
    assert.ok(held, 'the second-sorted (held) measure has the single rule');
    assert.equal(activeRules().some((note) => note.key === 'writing/chat/measure/colons_per_100w'), false);
    assert.equal(brain.getKnowledge(legacyId).superseded_by, held.id, 'never the declined first-sorted measure');
  });

  // ── meta-test ──────────────────────────────────────────────────────────────────────────────
  // The stub ALSO refuses a random subset of the measures it answers, by returning a rule that
  // quotes a numeral no basis holds — so those measures are DECLINED at today's row while their
  // neighbours are held. With the legacy grouped rules seeded at run 0, this is the drift that leaves
  // a partly covered legacy rule (a held measure beside a declined one) active beside its own
  // successor, and the one-rule-per-measure invariant is read after EVERY run, not only at the end.
  it('meta-test: 30 runs of drift keep one rule per measure and call only when a measure is open', async () => {
    resetWriting();
    const BASE = 'alpha beta gamma delta';
    // The live shape as the starting point; run 0 answers every asked measure, so a legacy rule
    // whose every measure is settled — and at least one held — is retired before the first
    // invariant is read. A refused measure is settled too (declined), never asked again until its row
    // moves, so a run can leave a legacy rule that only a LATER settling run retires.
    const startTable = corpusOf(BASE, '2026-04-01T00:00:00.000Z');
    const S = (name) => rowOf(startTable, name);
    for (const [summary, names] of [
      ['Keep the message short.', ['words']],
      ['Keep the sentences short.', ['sentences', 'words_per_sentence']],
      ['Do not stack marks.', ['colons_per_100w', 'exclamations_per_100w']],
      ['Rarely dash or quote.', ['em_dashes', 'quotes']],
      ['Keep it one block.', ['blocks', 'bullet_lines']],
    ]) {
      const written = await notes.writeSummarized({
        surface: 'chat', summary, how_to_apply: null, basis: measureBasis('chat', names.map(S)),
      });
      assert.equal(written.ok, true, JSON.stringify(written));
    }

    const random = profile.mulberry32(20261119);
    // Each drift moves a random subset of measures: a rate/bullet mark moves one, a longer sentence
    // moves several. No modifier introduces a digit, so any text the stub writes stays valid.
    const drifts = [
      (text) => `${text}!`,
      (text) => `${text}: and more`,
      (text) => `${text} — and more`,
      (text) => `"${text}"`,
      (text) => `${text}\n\n- one\n- two`,
      (text) => `${text} more words here`,
      (text) => text.replace('.', '? then more words.'),
    ];
    const kv = kvOf();
    const RUNS = 30;
    for (let run = 0; run < RUNS; run += 1) {
      let text = BASE;
      const moves = run === 0 ? 0 : 1 + Math.floor(random() * 2);
      for (let step = 0; step < moves; step += 1) text = drifts[Math.floor(random() * drifts.length)](text);
      const ts = new Date(Date.UTC(2026, 3, 2 + run)).toISOString();
      const table = corpusOf(text, ts);

      // The open set the run must ask about, read from the store and today's table with the module's
      // own pure helpers.
      const live = notes.listWritingNotes({ surface: 'chat', statuses: ['active', 'disputed'] }).notes;
      const declined = JSON.parse(kv.getKv(`${rules.DECLINED_PREFIX}chat`) || '{}');
      const held = measureRules.heldMeasures({ table, notes: live }).held;
      const open = measureRules.openMeasures({ table, held, declined });

      const complete = stubComplete({
        summarize: (content) => {
          const ask = askedOf(content) || [];
          const answered = run === 0 ? ask : ask.filter(() => random() < 0.7);
          const refused = answered.filter(() => random() < 0.5);
          return replyRefusing(answered, refused, run === 0 ? null : 'Apply it.');
        },
        maintain: addEveryPending,
      });
      const record = await runJob({ complete, kv, nowIso: ts });
      assert.equal(record.surfaces.chat.outcome, 'ok', `run ${run}`);

      // (3) the number of summarizing calls equals the number of runs with an open measure.
      assert.equal(summarizingCalls(complete).length, open.length ? 1 : 0, `run ${run}: call count`);
      assert.equal(record.surfaces.chat.measure.asked, open.length, `run ${run}: asked`);
      assert.equal(record.surfaces.chat.measure.held, held.size, `run ${run}: held`);

      // (1) no measure is quoted by two active rules of the surface — checked after EVERY run, so a
      // legacy rule left active beside a fresh single rule for one of its measures is a failure here.
      const active = activeRules();
      const quoted = new Map();
      for (const note of active) {
        const measures = note.basis && Array.isArray(note.basis.measures) ? note.basis.measures : [];
        assert.ok(measures.length >= 1, `run ${run}: a rule quotes a measure`);
        for (const measure of measures) {
          assert.equal(quoted.has(measure.name), false, `run ${run}: ${measure.name} is quoted twice`);
          quoted.set(measure.name, note.id);
        }
      }

      // (2) every active rule's basis numbers equal today's row for its measure.
      for (const note of active) {
        for (const measure of note.basis.measures) {
          const today = rowOf(table, measure.name);
          assert.deepEqual(
            { p10: measure.p10, p50: measure.p50, p90: measure.p90 },
            { p10: today.p10, p50: today.p50, p90: today.p90 },
            `run ${run}: ${note.key} carries today's ${measure.name} row`,
          );
        }
      }
    }
  });
});
