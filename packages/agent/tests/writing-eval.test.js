'use strict';

// The writing-eval harness and its chrF metric.
//
// Unit tier: the pairs come from a JSON file or from the shared brain fixture
// (tests/helpers/temp-brain-db.js `cloneDb`), and the LLM is a STUB — no network, no real client,
// no live brain, no banner of "run against the hub brain". The stub parses the prompt exactly the way
// a model would have to, which is what makes the split real: the held-out originals are simply not
// in the messages the stub receives.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sentenceChrf } = require('../lib/chrf');
const {
  runEval, parseArgs, buildPrompt, pairedBootstrap, numbersKept, loadPairsFromFile, main,
  normalizeCompletion, HELP, PAIRS_INSTRUCTION, BATCH_SIZE,
  // The sampling/variance/verdict surface.
  mulberry32, sampleVariance, mdeOf, nRequired, deltaVerdict, DEFAULT_SAMPLES, MDE_UNDERPOWERED,
  // The blind pairwise voice judge — the same harness, with its judge seams called.
  JUDGE_REFS, JUDGE_BATCH, SEED_JUDGE_REFS, SEED_JUDGE_ORDER,
  // The no-references control instruction the judge's control pass pins verbatim.
  JUDGE_CONTROL_INSTRUCTION,
} = require('../bin/writing-eval');
const { cloneDb } = require('./helpers/temp-brain-db');
// The judge is its own module with its OWN seeded PRNG (a different implementation from
// memory/writing-eval.js's), so it keeps that alias rather than the outer `mulberry32`.
const {
  judgePairs, mulberry32: mulberry32Judge, parseChoices, selectJudgeRefs,
  // The control prompt's own pin and the cue report of one pass's raw picks.
  JUDGE_REPLY_LINE, judgePairMessages, cuesOf,
} = require('../memory/writing-eval-judge');
const { acceptSupport } = require('../memory/accept-support');

const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/chrf-sacrebleu.json'), 'utf8'));

const TRAIN = [
  { neutral: 'We reviewed the garden plan yesterday afternoon.', original: 'Went through the garden plan yesterday.' },
  { neutral: 'Please reach out if you have any questions about the rollout.', original: 'Ping me if the rollout raises questions.' },
  { neutral: 'The migration reduced infrastructure costs by 12 percent in the second quarter.', original: 'The migration cut costs 12% in Q2.' },
  { neutral: 'I will be unavailable next week and Dana can help in my absence.', original: 'Out next week — Dana has this.' },
  { neutral: 'Congratulations on the launch, the team did excellent work.', original: 'Great work on the launch, team.' },
  { neutral: 'The index expanded from 30 million rows to 120 million rows.', original: 'The index grew from 30M to 120M rows.' },
];

const HELDOUT = [
  { neutral: 'The rollout plan is owned by Morgan as of today.', original: 'Morgan owns the rollout plan.' },
  { neutral: 'Both the latency and the throughput goals were exceeded this quarter.', original: 'We beat both the latency and throughput goals!' },
  { neutral: 'All tests are passing on the main branch right now.', original: 'Tests pass on main.' },
  { neutral: 'In the last year, two engineers joined the platform team.', original: 'Two engineers joined the platform team last year.' },
  { neutral: 'You do not need to take any action on this item.', original: 'No action needed from you.' },
  { neutral: 'The team shipped the new login flow on Tuesday morning.', original: 'Shipped the new login flow Tuesday.' },
  { neutral: 'Twice this quarter, reviewers read a comment as criticism.', original: 'Reviewers read a comment as criticism twice this quarter.' },
  { neutral: 'Could you please share the document prior to Friday?', original: 'Can you share the doc before Friday?' },
  { neutral: 'A single owner is needed for the entire garden.', original: 'We need one owner for the whole garden.' },
  { neutral: 'Please contact Dana next week because I will be out of office.', original: 'I will be out next week, so please ping Dana.' },
  { neutral: 'I am in agreement with the proposal made by Casey.', original: "I agree with Casey's proposal." },
  { neutral: 'Thank you for responding to this so quickly.', original: 'Thanks for jumping on this so fast!' },
];

let dir;
let pairsFile;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'writing-eval-'));
  pairsFile = path.join(dir, 'pairs.json');
  const rows = [...TRAIN.map((pair) => ({ ...pair, split: 'train' })), ...HELDOUT.map((pair) => ({ ...pair, split: 'heldout' }))];
  fs.writeFileSync(pairsFile, JSON.stringify(rows));
});

after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- stub complete seam

/** Split the prompt's numbered inputs out of the "Inputs:" section. */
function extractInputs(prompt) {
  const marker = '\nInputs:\n';
  const at = prompt.indexOf(marker);
  assert.notStrictEqual(at, -1, 'the prompt has an Inputs: section');
  return prompt.slice(at + marker.length)
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => line.replace(/^\d+\.\s*/, ''));
}

/** A stub `complete` seam: records every request, answers with `reply(inputs, prompt, request)`. */
function makeStub(reply) {
  const calls = [];
  const stub = {
    calls,
    prompts() { return calls.map((call) => call.messages.map((message) => message.content).join('\n')); },
    complete: async (messages, options = {}) => {
      calls.push({ messages, options });
      const prompt = messages.map((message) => message.content).join('\n');
      return { content: reply(extractInputs(prompt), prompt, { messages, options }) };
    },
  };
  return stub;
}

const HELDOUT_INDEX = new Map(HELDOUT.map((pair, index) => [pair.neutral, index]));

/** "the original for half the items, the neutral for the rest". */
const mixedStub = () => makeStub((inputs) => JSON.stringify(inputs.map((text) => {
  const index = HELDOUT_INDEX.get(text);
  assert.notStrictEqual(index, undefined, `stub only ever sees held-out neutrals: ${text}`);
  return index % 2 === 0 ? HELDOUT[index].original : text;
})));

const originalsStub = () => makeStub((inputs) => JSON.stringify(inputs.map((text) => HELDOUT[HELDOUT_INDEX.get(text)].original)));
const echoesNeutralStub = () => makeStub((inputs) => JSON.stringify(inputs));

function evalOpts(overrides = {}) {
  // Every earlier test above pins the ONE-sample run the file was written against, so the
  // K-sample loop (default 3) is exercised by the tests below and never silently changes them.
  return { register: 'message', n: HELDOUT.length, k: 3, seed: 1, samples: 1, judge: false, pairsFile, ...overrides };
}

// ---------------------------------------------------------------- chrF scoring

test('sentenceChrf matches the sacrebleu 2.6.0 fixtures within +/-0.5', () => {
  assert.strictEqual(FIXTURE.tool, 'sacrebleu 2.6.0');
  assert.strictEqual(FIXTURE.cases.length, 20);
  let worst = 0;
  let worstCase = null;
  for (const testCase of FIXTURE.cases) {
    const got = sentenceChrf(testCase.hyp, testCase.ref);
    const delta = Math.abs(got - testCase.chrf);
    if (delta > worst) { worst = delta; worstCase = testCase; }
    assert.ok(
      delta <= 0.5,
      `chrF(${JSON.stringify(testCase.hyp)}, ${JSON.stringify(testCase.ref)}) = ${got}, sacrebleu ${testCase.chrf}`,
    );
  }
  assert.ok(worst <= 0.5, `worst |chrF - sacrebleu| = ${worst} on ${JSON.stringify(worstCase)}`);
});

test('degenerate inputs are exactly sacrebleu (empty hypothesis, identical strings, no shared n-gram)', () => {
  assert.strictEqual(sentenceChrf('', 'something'), 0);
  assert.strictEqual(sentenceChrf('anything', ''), 0);
  assert.strictEqual(sentenceChrf('abc', 'xyz'), 0);
  assert.strictEqual(sentenceChrf('Great work on the launch, team.', 'Great work on the launch, team.'), 100);
  assert.strictEqual(sentenceChrf('Ship it', 'Ship   it'), 100, 'whitespace is not scored');
  assert.ok(sentenceChrf('abc', 'abcde') > 0 && sentenceChrf('abc', 'abcde') < 100);
});

// ----------------------------------------------------------------

test('a fixed seed and a fixed stub give byte-identical JSON on two runs', async () => {
  const first = await runEval(evalOpts({ complete: mixedStub().complete }));
  const second = await runEval(evalOpts({ complete: mixedStub().complete }));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(second)), JSON.parse(JSON.stringify(first)));
  // The pinned key list, extended by exactly the later keys (`samples`, `variance`, `items`,
  // `axes`), the newer keys (`available`, `split`) and the two verdict facts
  // (`lengths`, `voice_gates`) — with `mde`/`verdict`/`n_required`/`short_by` inside every
  // delta.
  assert.deepStrictEqual(Object.keys(first), [
    'register', 'n', 'available', 'split', 'k', 'seed', 'samples', 'model', 'task', 'failed_items',
    'lengths', 'voice_gates',
    'conditions', 'variance', 'items', 'delta_pairs_vs_neutral', 'axes', 'gate',
  ]);
  assert.strictEqual(first.n, HELDOUT.length);
  assert.strictEqual(first.available, HELDOUT.length, 'nothing was capped');
  assert.strictEqual(first.split, 'heldout', 'the default split is unchanged');
  assert.strictEqual(first.failed_items, 0);
  assert.strictEqual(first.task, 'writing-eval');
  assert.strictEqual(first.model, null, 'a bare-string seam resolves no model id');
  assert.strictEqual(first.samples, 1);
  assert.deepStrictEqual(Object.keys(first.delta_pairs_vs_neutral),
    ['mean', 'ci95', 'wins', 'mde', 'verdict', 'n_required', 'short_by']);
  assert.deepStrictEqual(first.axes.wording.pairs_vs_neutral, first.delta_pairs_vs_neutral, 'the wording axis IS the chrF delta');
  assert.deepStrictEqual(first.axes.voice, { judge: 'off', reason: null }, 'phase 2 owns the voice axis');
});

test('the reported model is the seam\'s own resolution, never a literal in this repo', async () => {
  const withModel = async (messages) => ({
    content: JSON.stringify(extractInputs(messages[0].content)),
    model: 'stub-registry-model-1',
  });
  const resolved = await runEval(evalOpts({ complete: withModel, n: 2 }));
  assert.strictEqual(resolved.model, 'stub-registry-model-1');
  assert.strictEqual(resolved.task, 'writing-eval');
  assert.strictEqual(resolved.gate, 'fail', 'echoing the neutral is no improvement');

  const bare = await runEval(evalOpts({ complete: echoesNeutralStub().complete, n: 2 }));
  assert.strictEqual(bare.model, null);
});

test('runEval refuses to run without the complete seam (the CLI always wires one)', async () => {
  await assert.rejects(() => runEval(evalOpts()), /complete\(messages, \{ maxTokens \}\) function/);
});

test('a stub that returns the originals moves pairs above neutral and the gate passes', async () => {
  const result = await runEval(evalOpts({ complete: originalsStub().complete }));
  assert.ok(result.delta_pairs_vs_neutral.mean > 0, `mean ${result.delta_pairs_vs_neutral.mean}`);
  assert.ok(result.delta_pairs_vs_neutral.ci95[0] > 0, `ci95 ${JSON.stringify(result.delta_pairs_vs_neutral.ci95)}`);
  assert.strictEqual(result.gate, 'pass');
  assert.strictEqual(result.conditions.pairs.chrf, 100);
  assert.ok(result.conditions.neutral.chrf > 0 && result.conditions.neutral.chrf < 100);
  assert.strictEqual(result.conditions.pairs.numbers_kept, 1);
  assert.strictEqual(result.conditions.neutral.numbers_kept, 1);
});

test('a stub that echoes the neutral text fails the gate', async () => {
  const result = await runEval(evalOpts({ complete: echoesNeutralStub().complete }));
  assert.strictEqual(result.delta_pairs_vs_neutral.mean, 0);
  assert.strictEqual(result.delta_pairs_vs_neutral.wins, 0);
  assert.strictEqual(result.gate, 'fail');
});

test('--with-profile gates on profile-pairs, not pairs-neutral', async () => {
  const profile = 'MARKER-ONLY-IN-PROFILE: this person writes short, clipped sentences.';
  const stub = makeStub((inputs, prompt) => JSON.stringify(
    prompt.includes('MARKER-ONLY-IN-PROFILE')
      ? inputs.map((text) => HELDOUT[HELDOUT_INDEX.get(text)].original)
      : inputs,
  ));
  const result = await runEval(evalOpts({ complete: stub.complete, profile }));
  assert.strictEqual(result.gate, 'pass');
  assert.ok(result.delta_profile_vs_pairs.mean > 0);
  assert.ok(result.delta_profile_vs_pairs.ci95[0] > 0);
  assert.strictEqual(result.delta_pairs_vs_neutral.mean, 0);
  // Two conditions per held-out item: P (no profile) and P+profile. Both prompts are recorded.
  assert.ok(stub.calls.length >= 2);
  assert.ok(stub.prompts().some((prompt) => prompt.includes('MARKER-ONLY-IN-PROFILE')));
  assert.ok(stub.prompts().some((prompt) => !prompt.includes('MARKER-ONLY-IN-PROFILE')));
});

test('numbers_kept counts kept digit sequences, not prose', () => {
  assert.strictEqual(numbersKept('cut costs 12% in Q2', 'reduced costs by 12% in Q2'), true);
  assert.strictEqual(numbersKept('cut costs 12%', 'cut costs 15%'), false);
  assert.strictEqual(numbersKept('no digits here', 'none here'), true);
  assert.strictEqual(numbersKept('30M to 120M', '120M to 30M'), true, 'order does not matter, the multiset does');
});

test('a stub reply of the wrong shape is retried once, then the batch fails and is counted', async () => {
  let attempt = 0;
  const stub = makeStub(() => {
    attempt += 1;
    return attempt === 1 ? 'not json at all' : JSON.stringify(['only one entry']);
  });
  const result = await runEval(evalOpts({ complete: stub.complete }));
  assert.strictEqual(result.failed_items, HELDOUT.length);
  assert.strictEqual(result.gate, 'fail');
  assert.strictEqual(stub.calls.length, 2, 'one retry for the single batch');
  assert.strictEqual(attempt, 2);
});

test('replies are batched at 25 sentences per call', async () => {
  const many = [];
  for (let index = 0; index < 30; index += 1) {
    many.push({ neutral: `Neutral input number ${index} about the garden.`, original: `Input ${index}: garden.`, split: 'heldout' });
  }
  const rows = [...TRAIN.map((pair) => ({ ...pair, split: 'train' })), ...many];
  const file = path.join(dir, 'many-pairs.json');
  fs.writeFileSync(file, JSON.stringify(rows));
  const stub = makeStub((inputs) => JSON.stringify(inputs.map((text) => `rewrite of ${text}`)));
  const result = await runEval({ register: 'document', n: 30, k: 2, seed: 7, samples: 1, judge: false, pairsFile: file, complete: stub.complete });
  assert.strictEqual(stub.calls.length, 2, '30 inputs -> 25 + 5');
  assert.strictEqual(result.n, 30);
  assert.strictEqual(result.failed_items, 0);
  assert.strictEqual(BATCH_SIZE, 25);
});

// ---------------------------------------------------------------- train/held-out split

test('held-out originals are never sent to the model; the k train pairs are', async () => {
  const stub = mixedStub();
  const result = await runEval(evalOpts({ complete: stub.complete, k: 2 }));
  assert.ok(stub.calls.length > 0);
  const prompts = stub.prompts();
  for (const prompt of prompts) {
    for (const pair of HELDOUT) {
      assert.ok(!prompt.includes(pair.original), `held-out original leaked into the prompt: ${pair.original}`);
    }
    assert.ok(prompt.includes(PAIRS_INSTRUCTION), 'the fixed instruction is present');
    // The k train pairs are shown: exactly two `neutral:`/`original:` blocks per prompt.
    assert.strictEqual((prompt.match(/^neutral: /gm) || []).length, 2);
    assert.strictEqual((prompt.match(/^original: /gm) || []).length, 2);
    assert.ok(TRAIN.some((pair) => prompt.includes(`original: ${pair.original}`)));
  }
  // ... and every held-out NEUTRAL is the model's input, by design.
  const sent = prompts.flatMap((prompt) => extractInputs(prompt));
  for (const pair of HELDOUT) assert.ok(sent.includes(pair.neutral), `held-out neutral was not evaluated: ${pair.neutral}`);
  assert.strictEqual(result.gate, 'pass');
});

test('the shown train pairs come from the pack’s order, so the seed cannot change them', async () => {
  const run = async (seed) => {
    const stub = mixedStub();
    await runEval(evalOpts({ complete: stub.complete, k: 2, seed }));
    return stub.prompts()[0].split('\n').filter((line) => line.startsWith('original: ')).join('|');
  };
  const four = await run(4);
  assert.strictEqual(four, await run(4));
  // Which pairs the rewriter is shown is the pack's answer (`writing-pair-order.js`
  // `orderPairs`), not a seed's.
  // The seed still seeds the neutral bootstrap and the per-item sample draws, so the verdict's numbers
  // may move — the SHOWN PAIRS may not. Before this rule the assertion was `notStrictEqual`.
  assert.strictEqual(await run(5), four, 'two seeds show the same pairs');
  assert.ok(four.length > 0, 'precondition: the fixture shows at least one train pair');
});

// ---------------------------------------------------------------- insufficient data

test('fewer than k train pairs is insufficient and makes no LLM call', async () => {
  const file = path.join(dir, 'thin-train.json');
  fs.writeFileSync(file, JSON.stringify([
    { ...TRAIN[0], split: 'train' },
    ...HELDOUT.map((pair) => ({ ...pair, split: 'heldout' })),
  ]));
  const stub = mixedStub();
  const result = await runEval({ register: 'message', k: 16, seed: 1, judge: false, pairsFile: file, complete: stub.complete });
  assert.strictEqual(result.gate, 'insufficient');
  assert.strictEqual(result.train_pairs, 1);
  assert.strictEqual(result.n, 0);
  assert.strictEqual(stub.calls.length, 0, 'an insufficient fixture never reaches the model');
});

test('fewer than 10 held-out pairs is insufficient and makes no LLM call', async () => {
  const file = path.join(dir, 'thin-heldout.json');
  fs.writeFileSync(file, JSON.stringify([
    ...TRAIN.map((pair) => ({ ...pair, split: 'train' })),
    ...HELDOUT.slice(0, 9).map((pair) => ({ ...pair, split: 'heldout' })),
  ]));
  const stub = mixedStub();
  const result = await runEval({ register: 'message', k: 2, seed: 1, judge: false, pairsFile: file, complete: stub.complete });
  assert.strictEqual(result.gate, 'insufficient');
  assert.strictEqual(result.heldout_pairs, 9);
  assert.strictEqual(stub.calls.length, 0);
});

test('a --pairs-file without split gets a seeded 25% held-out assignment', () => {
  const file = path.join(dir, 'unsplit.json');
  const rows = [...TRAIN, ...HELDOUT, ...TRAIN, ...HELDOUT].map(({ neutral, original }) => ({ neutral, original }));
  fs.writeFileSync(file, JSON.stringify(rows));
  const count = (pairs) => ({
    train: pairs.filter((pair) => pair.split === 'train').length,
    heldout: pairs.filter((pair) => pair.split === 'heldout').length,
  });
  assert.deepStrictEqual(count(loadPairsFromFile(file, 1)), { train: 27, heldout: 9 }, '25% of 36 pairs is held out');
  assert.deepStrictEqual(loadPairsFromFile(file, 1), loadPairsFromFile(file, 1));
  assert.notDeepStrictEqual(loadPairsFromFile(file, 1), loadPairsFromFile(file, 2), 'the split is seeded, not fixed');

  // An explicit split always wins over the assignment.
  const explicit = path.join(dir, 'explicit.json');
  fs.writeFileSync(explicit, JSON.stringify([{ ...TRAIN[0], split: 'heldout' }]));
  assert.strictEqual(loadPairsFromFile(explicit, 1)[0].split, 'heldout');
});

// ---------------------------------------------------------------- brain-backed pairs

/** Seed the shared brain fixture with writing_pair rows. The handle comes from the helper. */
function seedBrain(name, rows) {
  const d = cloneDb(dir, { name });
  try {
    rows.forEach((row, index) => {
      d.prepare('INSERT INTO memories (id, source, source_id, memory_type, content, metadata, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(row.id || `${name}-${index}`, row.source, row.id || `${name}-${index}`, row.memory_type, row.content, JSON.stringify(row.metadata), new Date(Date.UTC(2026, 0, 1)).toISOString());
    });
  } finally {
    d.close();
  }
  return path.join(dir, name);
}

function pairRow(index, register, split, pair, extra = {}) {
  return {
    id: `${register}-${split}-${index}`,
    source: 'memda-writing',
    memory_type: 'writing_pair',
    content: pair.original,
    metadata: { register, neutral: pair.neutral, split, ...extra },
  };
}

test('pairs are read from a temp brain DB, honouring register, split and revoked_at', async () => {
  const rows = [
    ...TRAIN.slice(0, 4).map((pair, index) => pairRow(index, 'message', 'train', pair)),
    ...HELDOUT.map((pair, index) => pairRow(index, 'message', 'heldout', pair)),
    // noise the harness must ignore:
    pairRow(99, 'message', 'heldout', { neutral: 'Withdrawn held-out row about the garden.', original: 'Withdrawn row.' }, { revoked_at: '2026-01-02T00:00:00Z' }),
    pairRow(98, 'document', 'heldout', { neutral: 'Document register held-out row.', original: 'Doc row.' }),
    { id: 'other-type', source: 'memda-writing', memory_type: 'writing_exemplar', content: 'Not a pair.', metadata: JSON.stringify({ register: 'message', split: 'heldout' }) },
    { id: 'other-source', source: 'slack', memory_type: 'writing_pair', content: 'Not our source.', metadata: JSON.stringify({ register: 'message', neutral: 'x', split: 'heldout' }) },
  ];
  const dbPath = seedBrain('brain-message.db', rows);

  const stub = makeStub((inputs) => JSON.stringify(inputs.map((text) => {
    const index = HELDOUT_INDEX.get(text);
    return index % 2 === 0 ? HELDOUT[index].original : text;
  })));
  const result = await runEval({ register: 'message', k: 2, seed: 1, judge: false, db: dbPath, complete: stub.complete });
  assert.strictEqual(result.n, HELDOUT.length, 'exactly the live message-register held-out rows');
  assert.strictEqual(result.failed_items, 0);
  assert.strictEqual(result.gate, 'pass');
  const sent = stub.prompts().flatMap((prompt) => extractInputs(prompt));
  assert.ok(!sent.includes('Withdrawn held-out row about the garden.'));
  assert.ok(!sent.includes('Document register held-out row.'));

  // The document register has one unrevoked held-out row -> insufficient, and no LLM call.
  const documentStub = makeStub(() => '[]');
  const documentResult = await runEval({ register: 'document', k: 2, seed: 1, judge: false, db: dbPath, complete: documentStub.complete });
  assert.strictEqual(documentResult.gate, 'insufficient');
  assert.strictEqual(documentResult.heldout_pairs, 1);
  assert.strictEqual(documentStub.calls.length, 0);
});

test('the brain connection is opened read-only', async () => {
  const dbPath = seedBrain('brain-readonly.db', [
    ...TRAIN.slice(0, 2).map((pair, index) => pairRow(index, 'message', 'train', pair)),
    ...HELDOUT.map((pair, index) => pairRow(index, 'message', 'heldout', pair)),
  ]);
  const before = fs.statSync(dbPath).size;
  const Database = require('better-sqlite3');
  const handle = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    assert.throws(
      () => handle.prepare('INSERT INTO memories (id, source, memory_type, content, timestamp) VALUES (?, ?, ?, ?, ?)')
        .run('nope', 's', 't', 'c', 'now'),
      /readonly|attempt to write/i,
    );
  } finally {
    handle.close();
  }
  const result = await runEval({ register: 'message', k: 2, n: 3, seed: 1, judge: false, db: dbPath, complete: echoesNeutralStub().complete });
  assert.strictEqual(result.n, 3);
  assert.strictEqual(fs.statSync(dbPath).size, before, 'a read-only eval never grows the brain file');
});

// ----------------------------------------------------------------
// `runEval({surface})` is the finer filter over the same store — it scores ONLY that surface's
// held-out pairs and draws its examples from that surface's train pairs, while `{register}` alone
// reads exactly what it always did.

test('a surface run scores that surface only and shows its examples; a register run is unchanged', async () => {
  // Chat-only noise: text that appears in NO email pair, so its presence in a prompt is a failure.
  const chatTrain = TRAIN.map((_, index) => ({ neutral: `Chat-only train neutral ${index} about the rollout plan.`, original: `Chat-only train original ${index}.` }));
  const chatHeldout = HELDOUT.map((_, index) => ({ neutral: `Chat-only held-out neutral ${index} about the garden.`, original: `Chat-only held-out original ${index}.` }));
  const dbPath = seedBrain('brain-surface.db', [
    ...TRAIN.map((pair, index) => pairRow(index, 'message', 'train', pair, { surface: 'email' })),
    ...HELDOUT.map((pair, index) => pairRow(100 + index, 'message', 'heldout', pair, { surface: 'email' })),
    ...chatTrain.map((pair, index) => pairRow(200 + index, 'message', 'train', pair, { surface: 'chat' })),
    ...chatHeldout.map((pair, index) => pairRow(300 + index, 'message', 'heldout', pair, { surface: 'chat' })),
  ]);

  const stub = makeStub((inputs) => JSON.stringify(inputs));
  const email = await runEval({ surface: 'email', k: 2, n: HELDOUT.length, seed: 1, samples: 1, judge: false, db: dbPath, complete: stub.complete });
  assert.strictEqual(email.register, 'message');
  assert.strictEqual(email.surface, 'email');
  assert.strictEqual(email.n, HELDOUT.length, 'only the email held-out pairs are scored');
  const emailInputs = stub.prompts().flatMap((prompt) => extractInputs(prompt));
  assert.strictEqual(emailInputs.length, HELDOUT.length);
  assert.ok(emailInputs.every((text) => HELDOUT_INDEX.has(text)), 'every scored item is an email held-out neutral');
  assert.ok(stub.prompts().every((prompt) => prompt.includes(TRAIN[0].neutral) || prompt.includes(TRAIN[1].neutral)), 'the examples are email train pairs');
  assert.ok(stub.prompts().every((prompt) => !prompt.includes('Chat-only')), 'a chat pair is never shown or scored');

  // `{register}` alone: the same store, every message-register pair, and no `surface` in the verdict.
  const plainStub = makeStub((inputs) => JSON.stringify(inputs));
  const plain = await runEval({ register: 'message', k: 2, seed: 1, samples: 1, judge: false, db: dbPath, complete: plainStub.complete });
  assert.strictEqual('surface' in plain, false, 'a register-only verdict carries no surface');
  assert.strictEqual(plain.n, HELDOUT.length + chatHeldout.length, 'the register read is unchanged: every message pair');
  assert.ok(plainStub.prompts().some((prompt) => prompt.includes('Chat-only')), 'and it may show a chat example');
});

// ---------------------------------------------------------------- CLI surface

test('--help documents every flag, and the CLI parser accepts them all', () => {
  const flags = ['--register', '--n', '--k', '--seed', '--pairs-file', '--db', '--with-profile', '--model', '--json', '--help'];
  for (const flag of flags) assert.ok(HELP.includes(flag), `--help must document ${flag}`);
  const parsed = parseArgs(['--register', 'document', '--n=5', '--k', '2', '--seed=9', '--pairs-file', '/tmp/p.json', '--db', '/tmp/b.db', '--with-profile', '/tmp/p.txt', '--model', 'm', '--json']);
  assert.deepStrictEqual(parsed, {
    json: true,
    help: false,
    register: 'document',
    n: 5,
    k: 2,
    seed: 9,
    pairsFile: '/tmp/p.json',
    db: '/tmp/b.db',
    withProfile: '/tmp/p.txt',
    model: 'm',
  });
  assert.strictEqual(parseArgs(['--help']).help, true);
  assert.match(parseArgs(['--n', 'x', '--register', 'message']).error, /--n must be a non-negative integer/);
  assert.match(parseArgs(['--register', 'memo']).error, /--register message\|document is required/);
  assert.match(parseArgs(['--nope']).error, /unknown argument/);
  assert.match(parseArgs(['--register']).error, /needs a value/);
});

test('CLI wiring: main() opens the brain before wiring completeForRole, and an injected complete skips both', async () => {
  const savedExitCode = process.exitCode;
  const calls = [];
  const sink = () => {
    const chunks = [];
    return { chunks, write(chunk) { chunks.push(chunk); return true; }, text() { return chunks.join(''); } };
  };
  const out = sink();
  const stub = originalsStub();
  const deps = {
    stdout: out,
    stderr: sink(),
    initBrain: () => calls.push('initBrain'),
    makeComplete: ({ model }) => {
      calls.push(`makeComplete:${model}`);
      return async (messages, options) => {
        calls.push('completeForRole');
        return stub.complete(messages, options);
      };
    },
    // The voice judge is ON for a CLI run (there is no seam to forget), so this test
    // hands it its own stub — the default one would reach for the brain/role resolver the assertions
    // above count. The fixture has fewer than k + JUDGE_REFS train pairs, so no judge reply is read.
    judgeComplete: async () => '[]',
  };
  const argv = ['--register', 'message', '--pairs-file', pairsFile, '--n', String(HELDOUT.length), '--k', '3'];
  try {
    await main(argv, deps);
    assert.strictEqual(calls[0], 'initBrain', 'the brain is opened first');
    assert.strictEqual(calls[1], 'makeComplete:null', 'and the role seam is built after it');
    assert.ok(calls.indexOf('initBrain') < calls.indexOf('completeForRole'), 'before the first completeForRole call');
    assert.match(out.text(), /^writing-eval task=writing-eval register=message /);
    assert.match(out.text(), /gate: pass/);

    // --model is an explicit registry id, passed through to the role seam untouched.
    calls.length = 0;
    await main([...argv, '--model', 'stub-registry-model-1'], deps);
    assert.deepStrictEqual(calls.slice(0, 2), ['initBrain', 'makeComplete:stub-registry-model-1']);

    calls.length = 0;
    out.chunks.length = 0;
    const injected = mixedStub();
    await main([...argv, '--json'], { ...deps, complete: injected.complete });
    assert.deepStrictEqual(calls, [], 'an injected complete never initializes the brain or the role seam');
    assert.ok(injected.calls.length > 0, 'the injected seam did the work');
    assert.strictEqual(JSON.parse(out.text()).gate, 'pass');

    // A usage error and --help never reach the wiring either.
    calls.length = 0;
    await main(['--register', 'memo'], deps);
    assert.deepStrictEqual(calls, []);
    await main(['--help'], deps);
    assert.deepStrictEqual(calls, []);
  } finally {
    // main() sets process.exitCode=2 on a usage error; never let that leak out of this file.
    process.exitCode = savedExitCode;
  }
});

test('normalizeCompletion accepts both seam shapes: a bare string, or completeForRole\'s {content, model}', () => {
  assert.deepStrictEqual(normalizeCompletion('plain text'), { content: 'plain text', model: null });
  assert.deepStrictEqual(
    normalizeCompletion({ content: 'text', model: 'stub-registry-model-1', usage: { total_tokens: 3 } }),
    { content: 'text', model: 'stub-registry-model-1' },
  );
  assert.deepStrictEqual(normalizeCompletion({ content: 'text' }), { content: 'text', model: null });
  assert.deepStrictEqual(normalizeCompletion({ model: 'stub-registry-model-1' }), { content: '', model: 'stub-registry-model-1' });
  assert.deepStrictEqual(normalizeCompletion(undefined), { content: '', model: null });
  assert.deepStrictEqual(normalizeCompletion({ content: 42, model: 7 }), { content: '', model: null });
});

test('buildPrompt keeps the pinned instruction text and the neutral/original pair grammar', () => {
  const prompt = buildPrompt({ trainPairs: [TRAIN[0]], inputs: ['One input.'], profile: null });
  assert.ok(prompt.includes(PAIRS_INSTRUCTION));
  assert.match(prompt, /\n1\.\nneutral: .*\noriginal: .*\n\nInputs:\n1\. One input\.$/);
  assert.strictEqual(buildPrompt({ trainPairs: [], inputs: [], profile: null }).includes("person's own description"), false);
});

test('pairedBootstrap is seeded and reports mean, ci95 and wins', () => {
  const deltas = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const first = pairedBootstrap(deltas, { seed: 3 });
  const second = pairedBootstrap(deltas, { seed: 3 });
  assert.deepStrictEqual(first, second);
  assert.strictEqual(first.mean, 5.5);
  assert.strictEqual(first.wins, 10);
  assert.ok(first.ci95[0] < first.mean && first.mean < first.ci95[1]);
  assert.deepStrictEqual(pairedBootstrap([], { seed: 1 }), { mean: 0, ci95: [0, 0], wins: 0 });
});

// ---------------------------------------------------------------- the metric
// The eval keeps per-item numbers, samples each item K times, reports the variance components and the
// smallest effect it could detect, and NEVER puts text in the result. None of this changes `gate` —
// the gate decision is separate.

/** One stub call answers with the held-out originals, the next with the neutrals, and so on. */
function alternatingStub() {
  let call = 0;
  return makeStub((inputs) => {
    const useOriginals = call % 2 === 0;
    call += 1;
    return JSON.stringify(inputs.map((text) => (
      useOriginals ? HELDOUT[HELDOUT_INDEX.get(text)].original : text
    )));
  });
}

/**
 * A stochastic rewriter (the meta-test): for every input it answers with that input's ORIGINAL with
 * probability `p` and with the input (the neutral) otherwise, on one seeded PRNG per run. The two arms
 * of one run are told apart by the profile marker the profile arm's prompt carries, so `pPairs ===
 * pProfile` is an A/A comparison (there is no effect) and `0.3` vs `0.7` is a large one.
 */
function makeStochasticStub({ seed, pairs, pPairs = 0.5, pProfile = pPairs } = {}) {
  const rand = mulberry32(seed);
  const index = new Map(pairs.map((pair) => [pair.neutral, pair]));
  return makeStub((inputs, prompt) => {
    const p = prompt.includes(STOCHASTIC_PROFILE) ? pProfile : pPairs;
    return JSON.stringify(inputs.map((text) => {
      const pair = index.get(text);
      assert.notStrictEqual(pair, undefined, `stub only ever sees its own held-out neutrals: ${text}`);
      return rand() < p ? pair.original : text;
    }));
  });
}
const STOCHASTIC_PROFILE = 'STOCHASTIC-PROFILE-MARKER: writes short, clipped sentences.';

/** Meta-test fixture: 40 held-out pairs whose neutral sits a wide, even margin below its original. */
function metaPairsFile() {
  const rows = [];
  for (let i = 0; i < 40; i += 1) {
    rows.push({ neutral: `Neutral variant ${i} describes the plan that names one owner for the whole garden.`, original: `Item ${i}: the plan names one owner.`, split: 'heldout' });
  }
  for (let i = 0; i < 6; i += 1) {
    rows.push({ neutral: `Train neutral ${i} about the rollout plan.`, original: `Train ${i}.`, split: 'train' });
  }
  const file = path.join(dir, 'meta-pairs.json');
  fs.writeFileSync(file, JSON.stringify(rows));
  return { file, heldout: rows.filter((row) => row.split === 'heldout') };
}

test('samples:K makes K independent rewrite calls per batch, and keeps K scores per item', async () => {
  assert.strictEqual(DEFAULT_SAMPLES, 3, 'the default is K=3');
  const one = mixedStub();
  const single = await runEval(evalOpts({ complete: one.complete, samples: 1 }));
  const three = mixedStub();
  const triple = await runEval(evalOpts({ complete: three.complete, samples: 3 }));
  assert.strictEqual(single.items[0].chrf.pairs.length, 1);
  assert.strictEqual(triple.items[0].chrf.pairs.length, 3);
  assert.strictEqual(three.calls.length, 3 * one.calls.length, 'K× the rewrite calls of samples:1');
  assert.strictEqual(triple.items.length, HELDOUT.length, 'one entry per held-out item, in order');
  assert.strictEqual(triple.samples, 3);

  // Omitted, `samples` is DEFAULT_SAMPLES; a value that is not an integer >= 1 is a usage error.
  const bare = evalOpts({ complete: mixedStub().complete });
  delete bare.samples;
  assert.strictEqual((await runEval(bare)).samples, 3);
  await assert.rejects(() => runEval(evalOpts({ complete: mixedStub().complete, samples: 0 })), /samples must be an integer >= 1/);
  await assert.rejects(() => runEval(evalOpts({ complete: mixedStub().complete, samples: 1.5 })), /samples must be an integer >= 1/);
});

test('variance reports what is sampling noise and what is item spread', async () => {
  // Samples that disagree make the within-item variance positive...
  const noisy = await runEval(evalOpts({ complete: alternatingStub().complete, samples: 3 }));
  assert.ok(noisy.variance.pairs.within_item_var > 0, 'differing samples are noise inside an item');
  assert.ok(noisy.variance.pairs.noise_share > 0, 'and that noise is reported as a share');

  // ...a stub that answers the same thing every time has none of it, while the item means still differ.
  const steady = await runEval(evalOpts({ complete: mixedStub().complete, samples: 3 }));
  assert.strictEqual(steady.variance.pairs.within_item_var, 0);
  assert.strictEqual(steady.variance.pairs.noise_share, 0);
  assert.ok(steady.variance.pairs.between_item_var > 0, 'the items themselves differ');

  // K=1 leaves nothing to measure within an item.
  const single = await runEval(evalOpts({ complete: mixedStub().complete, samples: 1 }));
  assert.strictEqual(single.variance.pairs.within_item_var, 0);
  assert.strictEqual(single.variance.pairs.noise_share, 0);
  assert.strictEqual('profile' in single.variance, false, 'no profile arm, no profile variance');
});

test('mde is 2.80·sd/√n, and a CI containing 0 with mde > 2.0 is underpowered', async () => {
  const deltas = [-5, 5, -5, 5];
  const sd = Math.sqrt(sampleVariance(deltas));
  assert.strictEqual(sampleVariance([1, 2, 3, 4]), 5 / 3, 'the sample variance (n-1) both readers use');
  assert.ok(Math.abs(mdeOf(deltas) - 2.8 * sd / Math.sqrt(deltas.length)) < 1e-9, `mde ${mdeOf(deltas)}`);
  assert.strictEqual(mdeOf([]), 0);

  // The verdict rules, on raw deltas.
  assert.strictEqual(deltaVerdict({ ci95: [0.1, 5], mde: 9 }), 'pass');
  assert.strictEqual(deltaVerdict({ ci95: [-5, -0.1], mde: 9 }), 'fail');
  assert.strictEqual(deltaVerdict({ ci95: [-5, 5], mde: MDE_UNDERPOWERED + 0.0001 }), 'underpowered');
  assert.strictEqual(deltaVerdict({ ci95: [-5, 5], mde: MDE_UNDERPOWERED }), 'fail');
  assert.strictEqual(MDE_UNDERPOWERED, 2.0);

  // ... and end to end: a stub that answers with the original for half the items and with a text that
  // shares nothing with the original for the other half spreads the per-item deltas wide enough that
  // this n cannot tell the sign — the run says so instead of claiming "no effect".
  const wild = makeStub((inputs) => JSON.stringify(inputs.map((text, index) => (
    index % 2 === 0 ? HELDOUT[HELDOUT_INDEX.get(text)].original : 'zzzzzzzz zzzzzzzz'
  ))));
  const result = await runEval(evalOpts({ complete: wild.complete, samples: 3 }));
  assert.ok(result.delta_pairs_vs_neutral.ci95[0] <= 0 && result.delta_pairs_vs_neutral.ci95[1] >= 0,
    `CI must contain 0: ${JSON.stringify(result.delta_pairs_vs_neutral.ci95)}`);
  assert.ok(result.delta_pairs_vs_neutral.mde > MDE_UNDERPOWERED, `mde ${result.delta_pairs_vs_neutral.mde}`);
  assert.strictEqual(result.delta_pairs_vs_neutral.verdict, 'underpowered');
  assert.strictEqual(result.gate, 'fail', 'the chrF gate is unchanged by the new verdict');

  // The reported mde is the same number the formula gives for the reported per-item means.
  const perItem = result.items.map((item) => item.chrf.pairs[0] - item.chrf.neutral);
  assert.ok(Math.abs(mdeOf(perItem) - result.delta_pairs_vs_neutral.mde) < 1e-4);
});

test('items[] carries numbers and labels only, never text', async () => {
  const result = await runEval(evalOpts({ complete: mixedStub().complete, samples: 3 }));
  const json = JSON.stringify(result);
  for (const pair of [...HELDOUT, ...TRAIN]) {
    assert.ok(!json.includes(pair.original), `an original leaked into the result: ${pair.original}`);
    assert.ok(!json.includes(pair.neutral), `a neutral leaked into the result: ${pair.neutral}`);
  }
  assert.strictEqual(result.items.length, HELDOUT.length);
  assert.deepStrictEqual(Object.keys(result.items[0]), ['chrf']);
  assert.deepStrictEqual(Object.keys(result.items[0].chrf), ['neutral', 'pairs']);
  assert.strictEqual(typeof result.items[0].chrf.neutral, 'number');
  assert.strictEqual(result.items[0].chrf.pairs.length, 3);
  assert.ok(result.items[0].chrf.pairs.every((value) => typeof value === 'number'));
  assert.ok(Math.abs(result.items[0].chrf.neutral - sentenceChrf(HELDOUT[0].neutral, HELDOUT[0].original)) < 1e-4);
});

test('samples:1 + judge:false is today\'s result plus only the new keys, gate unchanged', async () => {
  const result = await runEval(evalOpts({ complete: mixedStub().complete, samples: 1, judge: false }));
  const before = ['register', 'n', 'k', 'seed', 'model', 'task', 'failed_items', 'conditions', 'delta_pairs_vs_neutral', 'gate'];
  const added = ['samples', 'variance', 'items', 'axes', 'available', 'split', 'lengths', 'voice_gates'];
  assert.deepStrictEqual(Object.keys(result).filter((key) => !added.includes(key)), before);
  assert.strictEqual(result.gate, 'pass', 'the determinism fixture gates exactly as it did before');

  // The old keys still carry the pre-sampling numbers: with one sample every mean is a single score.
  assert.ok(result.conditions.pairs.chrf > result.conditions.neutral.chrf, 'the mixed stub moves the pairs arm above the neutral');
  assert.strictEqual(result.items.filter((item) => item.chrf.pairs[0] === 100).length, HELDOUT.length / 2,
    'the even-indexed items were answered with the original (chrF 100)');
  const deltas = result.items.map((item) => item.chrf.pairs[0] - item.chrf.neutral);
  assert.strictEqual(result.delta_pairs_vs_neutral.wins, deltas.filter((delta) => delta > 0).length);
  assert.ok(Math.abs(result.delta_pairs_vs_neutral.mean - deltas.reduce((sum, delta) => sum + delta, 0) / deltas.length) < 1e-3);
  assert.deepStrictEqual(result.items.map((item) => item.chrf.pairs.length), new Array(HELDOUT.length).fill(1));
});

// ---------------------------------------------------------------- judge sizing
// Every item of the split is scored by default, every delta says how many items its own variance
// needs, a validation split keeps the held-out population untouched, and the voice judge is valid only
// when its references measurably move it.

test('n omitted scores every item of the split, an integer n caps, and available is reported', async () => {
  const bare = evalOpts({ complete: mixedStub().complete });
  delete bare.n;
  const all = await runEval(bare);
  assert.strictEqual(all.n, HELDOUT.length, 'no n means every item of the split');
  assert.strictEqual(all.available, HELDOUT.length, 'and available is the split size before any cap');
  assert.strictEqual(all.split, 'heldout');
  assert.strictEqual(all.items.length, HELDOUT.length);

  const capped = await runEval(evalOpts({ complete: mixedStub().complete, n: 5 }));
  assert.strictEqual(capped.n, 5, 'an integer n still caps (tests rely on it)');
  assert.strictEqual(capped.available, HELDOUT.length, 'available is the split, not the cap');
  assert.strictEqual(capped.items.length, 5);
});

test('n_required is the inverse of mde, short_by is the gap, both null under 2 deltas', async () => {
  // A fixed delta vector: sd = sqrt(5/3), so n_required = ⌈(2.80 · sd / 2.0)²⌉ = ⌈3.2667⌉ = 4.
  const deltas = [1, 2, 3, 4];
  const sd = Math.sqrt(sampleVariance(deltas));
  assert.strictEqual(nRequired(deltas), Math.ceil(((2.8 * sd) / 2.0) ** 2));
  assert.strictEqual(nRequired(deltas), 4);
  assert.strictEqual(nRequired([5]), null, 'one delta has no sample variance');
  assert.strictEqual(nRequired([]), null);
  assert.strictEqual(nRequired(undefined), null);

  // End to end: the reported delta carries the same number the raw per-item deltas give, and short_by
  // is exactly the run's own gap to it.
  const result = await runEval(evalOpts({ complete: mixedStub().complete, samples: 1 }));
  const perItem = result.items.map((item) => item.chrf.pairs[0] - item.chrf.neutral);
  assert.strictEqual(result.delta_pairs_vs_neutral.n_required, nRequired(perItem));
  assert.strictEqual(result.delta_pairs_vs_neutral.short_by,
    Math.max(0, result.delta_pairs_vs_neutral.n_required - result.n));
  assert.ok(Number.isInteger(result.delta_pairs_vs_neutral.short_by) && result.delta_pairs_vs_neutral.short_by >= 0);
});

test('split:validation scores TRAIN pairs beyond k and never touches held-out', async () => {
  // train = 30 >= k + JUDGE_REFS + MIN_HELDOUT, so the validation pool is 30 - 3 - 12 = 15 items (the
  // last JUDGE_REFS are reserved as the judge's references); cap it at 4 so the assertions stay small
  // and the shuffle is the only thing that decides which pair is which.
  const rows = [];
  for (let index = 0; index < 30; index += 1) rows.push({ neutral: `Val train neutral ${index}.`, original: `Val train original ${index}.`, split: 'train' });
  for (let index = 0; index < 12; index += 1) rows.push({ neutral: `Val held-out neutral ${index}.`, original: `Val held-out original ${index}.`, split: 'heldout' });
  const file = path.join(dir, 'validation-pairs.json');
  fs.writeFileSync(file, JSON.stringify(rows));
  const train = rows.filter((row) => row.split === 'train');

  const stub = makeStub((inputs) => JSON.stringify(inputs));
  const result = await runEval({
    register: 'message', split: 'validation', n: 4, k: 3, seed: 1, samples: 1, judge: false,
    pairsFile: file, complete: stub.complete,
  });
  assert.strictEqual(result.split, 'validation');
  assert.strictEqual(result.n, 4);
  assert.strictEqual(result.available, 15, 'available = train beyond k AND the JUDGE_REFS reserve');

  const sent = stub.prompts().flatMap((prompt) => extractInputs(prompt));
  assert.strictEqual(sent.length, 4);
  const trainNeutrals = new Set(train.map((pair) => pair.neutral));
  const heldoutNeutrals = new Set(rows.filter((row) => row.split === 'heldout').map((row) => row.neutral));
  for (const text of sent) {
    assert.ok(trainNeutrals.has(text), `a validation item is a TRAIN neutral: ${text}`);
    assert.ok(!heldoutNeutrals.has(text), 'held-out is never scored on the validation split');
  }
  // The k shown pairs and the scored items come from ONE shuffle, so they never intersect.
  const shown = new Set(stub.prompts().flatMap((prompt) => [...prompt.matchAll(/^original: (.*)$/gm)].map((match) => match[1])));
  assert.strictEqual(shown.size, 3, 'exactly k train originals are shown');
  const neutralOf = new Map(train.map((pair) => [pair.original, pair.neutral]));
  for (const original of shown) assert.ok(!sent.includes(neutralOf.get(original)), 'a shown pair is never also scored');
  for (const original of shown) assert.ok(!sent.includes(original), 'and its original is never scored either');
});

test('split:validation refuses too_few_validation, with no model call', async () => {
  const file = path.join(dir, 'thin-validation.json');
  fs.writeFileSync(file, JSON.stringify([
    ...TRAIN.map((pair) => ({ ...pair, split: 'train' })),
    ...HELDOUT.map((pair) => ({ ...pair, split: 'heldout' })),
  ]));
  const stub = mixedStub();
  const result = await runEval({
    register: 'message', split: 'validation', k: 16, seed: 1, judge: false, pairsFile: file, complete: stub.complete,
  });
  assert.strictEqual(result.gate, 'insufficient');
  assert.strictEqual(result.reason, 'too_few_validation');
  assert.strictEqual(result.split, 'validation');
  assert.strictEqual(result.train_pairs, TRAIN.length);
  assert.strictEqual(result.n, 0);
  assert.strictEqual(stub.calls.length, 0, 'an insufficient validation split never reaches the model');
});

test('validation references exclude the k shown pairs AND the validation items', async () => {
  const rows = [];
  for (let index = 0; index < 30; index += 1) rows.push({ neutral: `Val train neutral ${index}.`, original: `Val train original ${index}.`, split: 'train' });
  for (let index = 0; index < 12; index += 1) rows.push({ neutral: `Val held-out neutral ${index}.`, original: `Val held-out original ${index}.`, split: 'heldout' });
  const file = path.join(dir, 'validation-refs.json');
  fs.writeFileSync(file, JSON.stringify(rows));
  const rowsByNeutral = new Map(rows.map((row) => [row.neutral, row]));
  const trainOriginals = new Set(rows.filter((row) => row.split === 'train').map((row) => row.original));

  const rewriter = makeStub((inputs) => JSON.stringify(inputs));
  const judgeCalls = [];
  const judgeComplete = async (messages) => {
    const content = String(messages[0].content);
    judgeCalls.push(content);
    const count = (content.match(/^Item \d+:/gm) || []).length;
    return JSON.stringify(new Array(count).fill('A'));
  };
  const result = await runEval({
    register: 'message', split: 'validation', n: 6, k: 3, seed: 2, samples: 1, pairsFile: file,
    complete: rewriter.complete, judgeComplete,
  });

  const shownOriginals = new Set(rewriter.prompts().flatMap((prompt) => [...prompt.matchAll(/^original: (.*)$/gm)].map((match) => match[1])));
  const itemOriginals = new Set(rewriter.prompts()
    .flatMap((prompt) => extractInputs(prompt))
    .map((neutral) => rowsByNeutral.get(neutral).original));
  const refs = judgeCalls[0].split('\n').filter((line) => line.startsWith('- ')).map((line) => line.slice(2));
  assert.strictEqual(refs.length, JUDGE_REFS, 'the validation split still draws a reference set');
  for (const reference of refs) {
    assert.ok(trainOriginals.has(reference), `a reference is a TRAIN original: ${reference}`);
    assert.ok(!shownOriginals.has(reference), 'the k shown pairs are never references');
    assert.ok(!itemOriginals.has(reference), 'a validation item is never its own reference');
  }
  assert.strictEqual(result.axes.voice.judge, 'judge_invalid', 'an all-A judge decides nothing on either pass');
  assert.strictEqual(result.axes.voice.reason, 'discordant_below_min');
});

test('the mechanism tells noise from effect (noise calibration, 20 seeds)', async () => {  const { file, heldout } = metaPairsFile();
  const run = (seed, pPairs, pProfile) => runEval({
    register: 'message', n: heldout.length, k: 3, seed, samples: 3, judge: false, pairsFile: file,
    profile: STOCHASTIC_PROFILE,
    complete: makeStochasticStub({ seed, pairs: heldout, pPairs, pProfile }).complete,
  });

  let falseResults = 0;
  for (let seed = 0; seed < 20; seed += 1) {
    // A/A: both arms are the same condition, so any CI that excludes 0 is a false positive.
    const ci = (await run(seed, 0.5, 0.5)).delta_profile_vs_pairs.ci95;
    if (ci[0] > 0 || ci[1] < 0) falseResults += 1;
  }
  assert.ok(falseResults <= 2, `an A/A comparison claimed an effect in ${falseResults} of 20 seeds`);

  let passes = 0;
  for (let seed = 0; seed < 20; seed += 1) {
    // A large real effect: the profile arm answers with the owner's original 70% of the time, the
    // pairs arm 30%. Every seed must see it.
    if ((await run(seed, 0.3, 0.7)).delta_profile_vs_pairs.verdict === 'pass') passes += 1;
  }
  assert.strictEqual(passes, 20, 'a 0.4 write-rate gap is detected in every seed');
});

// ================================================================ writing-eval-judge
// Folded in from tests/writing-eval-judge.test.js (test-file-count ceiling). The judge fixture and
// its before/after hooks are scoped to this describe so they cannot clobber the eval file-level
// `dir`/`pairsFile` the tests above rely on.
describe('writing-eval-judge', () => {
  // ---------------------------------------------------------------- the fixture

  const TRAIN_COUNT = 40;
  const HELDOUT_COUNT = 12;
  const K = 3;                       // train pairs the rewriter is shown
  const PROFILE = 'PROFILE-MARKER: this person writes short, clipped sentences.';

  /** The owner's own sentence `index` — always SHORTER than its neutral, which the biased judge wants. */
  const ownerText = (index) => `Owner ${index} sent it short.`;
  /** The verbose neutral of the same fact: longer, so a length-biased judge prefers THIS side. */
  const neutralText = (index) => `The neutral variant number ${index} spells the very same fact out at much greater length.`;

  const TRAIN_ORIGINALS = new Set(Array.from({ length: TRAIN_COUNT }, (_, index) => ownerText(index)));
  const OWNER_ORIGINALS = new Set([
    ...TRAIN_ORIGINALS,
    ...Array.from({ length: HELDOUT_COUNT }, (_, index) => ownerText(100 + index)),
  ]);
  const NEUTRAL_TO_ORIGINAL = new Map([
    ...Array.from({ length: TRAIN_COUNT }, (_, index) => [neutralText(index), ownerText(index)]),
    ...Array.from({ length: HELDOUT_COUNT }, (_, index) => [neutralText(100 + index), ownerText(100 + index)]),
  ]);

  let dir;
  let pairsFile;
  let thinPairsFile;

  function writePairs(file, train, heldout) {
    const rows = [];
    for (let index = 0; index < train; index += 1) rows.push({ original: ownerText(index), neutral: neutralText(index), split: 'train' });
    for (let index = 0; index < heldout; index += 1) rows.push({ original: ownerText(100 + index), neutral: neutralText(100 + index), split: 'heldout' });
    fs.writeFileSync(file, JSON.stringify(rows));
  }

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'writing-eval-judge-'));
    pairsFile = path.join(dir, 'pairs.json');
    thinPairsFile = path.join(dir, 'thin.json');
    writePairs(pairsFile, TRAIN_COUNT, HELDOUT_COUNT);
    // train = 12 < k + JUDGE_REFS: no reference set can be drawn, so the judge refuses to run.
    writePairs(thinPairsFile, 12, HELDOUT_COUNT);
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------- stubs

  /** The `Inputs:` section of a rewrite prompt, as the model would read it. */
  function extractInputs(prompt) {
    const marker = '\nInputs:\n';
    const at = prompt.indexOf(marker);
    assert.notStrictEqual(at, -1, 'the rewrite prompt has an Inputs: section');
    return prompt.slice(at + marker.length).split('\n').filter(Boolean).map((line) => line.replace(/^\d+\.\s*/, ''));
  }

  /** One `Item i: A: … B: …` line of a judge prompt, as `[a, b]`. */
  function itemLines(prompt) {
    return [...String(prompt).matchAll(/^Item \d+: A: (.*) B: (.*)$/gm)].map((match) => [match[1], match[2]]);
  }

  /**
   * The rewriter seam. `profileImproves` puts the owner's own original into the arm that is shown the
   * profile (the case the gate exists for) and the neutral into the plain arm; `false` swaps them.
   */
  function rewriteStub({ profileImproves = true } = {}) {
    const calls = [];
    const complete = async (messages) => {
      const prompt = String(messages[0].content);
      calls.push(prompt);
      const withProfile = prompt.includes(PROFILE);
      const improves = withProfile === profileImproves;
      return JSON.stringify(extractInputs(prompt).map((text) => (improves ? NEUTRAL_TO_ORIGINAL.get(text) : text)));
    };
    return { complete, calls };
  }

  /** The first line of a references pass (memory/writing-eval-judge.js `judgePairMessages`). */
  const REFERENCE_HEADER = 'Reference messages written by this author:';

  /**
   * The judge seam. By default it answers with the side that IS one of the owner's own sentences (which
   * is what "picks the owner" means for a real judge here) — but ONLY on the references pass: the
   * control pass (no reference block) has nothing to go on, so this judge answers the side that
   * is NOT one of the owner's sentences. That makes the references the thing that moved it. With
   * `lengthBias > 0` it prefers the longer candidate that share of the time and is otherwise random —
   * the length-biased judge.
   */
  function judgeStub({ lengthBias = 0, seed = 4211 } = {}) {
    const calls = [];
    const random = mulberry32Judge(seed);
    const complete = async (messages) => {
      const content = String(messages[0].content);
      calls.push(content);
      const withRefs = content.startsWith(REFERENCE_HEADER);
      return JSON.stringify(itemLines(content).map(([a, b]) => {
        if (!withRefs) return OWNER_ORIGINALS.has(a) ? 'B' : 'A';
        if (!lengthBias) return OWNER_ORIGINALS.has(a) ? 'A' : 'B';
        const longer = a.length === b.length ? (random() < 0.5 ? 'A' : 'B') : (a.length > b.length ? 'A' : 'B');
        return random() < lengthBias ? longer : (random() < 0.5 ? 'A' : 'B');
      }));
    };
    return { complete, calls };
  }

  /** Wrap a seam so its reply names a resolved model id (completeForRole's `{content, model}` shape). */
  const withModel = (complete, model) => async (messages, options) => ({
    content: await complete(messages, options), model,
  });

  /** A judge seam that answers the same unusable text every time. */
  function garbageStub() {
    const calls = [];
    const complete = async (messages) => {
      calls.push(String(messages[0].content));
      return 'I am not a JSON array of A/B, sorry.';
    };
    return { complete, calls };
  }

  // ---------------------------------------------------------------- the run helper

  function evalOpts(overrides = {}) {
    return {
      register: 'message', n: HELDOUT_COUNT, k: K, seed: 1, samples: 1, pairsFile,
      ...overrides,
    };
  }

  // ---------------------------------------------------------------- (unit)

  test('every item is judged twice with the candidates swapped, and only agreement is kept', async () => {
    const items = Array.from({ length: HELDOUT_COUNT }, (_, index) => ({ x: ownerText(index), y: neutralText(index) }));
    const refs = Array.from({ length: JUDGE_REFS }, (_, index) => ownerText(index + 200));
    const calls = [];
    const alwaysA = async (messages) => {
      calls.push(String(messages[0].content));
      return JSON.stringify(new Array(itemLines(calls[calls.length - 1]).length).fill('A'));
    };

    const result = await judgePairs({ refs, items, complete: alwaysA, seed: 9 });
    // A judge that always answers "A" votes for whichever side happened to be A: never the same side
    // twice, so every item is a tie and nothing is decided.
    assert.deepStrictEqual(result.outcomes, items.map(() => 'tie'));
    assert.strictEqual(result.incomplete, false);
    // 12 items, JUDGE_BATCH = 10: two calls per pass, two passes.
    assert.strictEqual(JUDGE_BATCH, 10);
    assert.strictEqual(calls.length, 4);
    assert.strictEqual(itemLines(calls[0]).length, 10, 'the first batch holds the batch size');
    assert.strictEqual(itemLines(calls[1]).length, 2, 'the remainder is its own batch');
    // Pass 2 really is the swap of pass 1, item by item.
    items.forEach((item, index) => {
      const first = itemLines(calls[0].concat('\n', calls[1]))[index];
      const second = itemLines(calls[2].concat('\n', calls[3]))[index];
      assert.deepStrictEqual([first[0], first[1]], [second[1], second[0]], `item ${index} is swapped`);
    });
    // The prompt carries the reference messages and NOTHING else: no rule, no profile, no side label.
    for (const content of calls) {
      const references = content.split('\n').filter((line) => line.startsWith('- '));
      assert.strictEqual(references.length, JUDGE_REFS, 'exactly JUDGE_REFS reference messages');
      assert.ok(!content.includes(PROFILE));
      assert.ok(!/original:|neutral:/i.test(content), 'no side is ever named');
    }
  });

  test('parseChoices accepts one A/B per item and rejects everything else', () => {
    assert.deepStrictEqual(parseChoices('["A","B"]', 2), ['A', 'B']);
    assert.deepStrictEqual(parseChoices('  ["b", "a"]  ', 2), ['B', 'A']);
    assert.strictEqual(parseChoices('["A"]', 2), null, 'a short reply is unusable');
    assert.strictEqual(parseChoices('["A","B","C"]', 2), null, 'an unknown letter is unusable');
    assert.strictEqual(parseChoices('A, B', 2), null);
    assert.strictEqual(parseChoices('', 2), null);
  });

  // ---------------------------------------------------------------- (end to end)

  test('a judge that always answers "A" yields all ties, judge_invalid and discordant_below_min', async () => {
    const calls = [];
    const alwaysA = async (messages) => {
      calls.push(String(messages[0].content));
      return JSON.stringify(new Array(itemLines(calls[calls.length - 1]).length).fill('A'));
    };
    const result = await runEval(evalOpts({ complete: rewriteStub().complete, judgeComplete: alwaysA, profile: PROFILE }));

    const voice = result.axes.voice;
    assert.strictEqual(voice.judge, 'judge_invalid');
    assert.strictEqual(voice.reason, 'discordant_below_min');
    assert.deepStrictEqual(voice.validity, { supports: 0, opposes: 0, ties: HELDOUT_COUNT, wilson_low: 0 });
    assert.ok(!('profile_vs_pairs' in voice), 'an invalid judge certifies no comparison');
    assert.deepStrictEqual(result.items.map((item) => item.judge.validity), new Array(HELDOUT_COUNT).fill('tie'));
    // Nothing was decided, and the chrF gate is untouched by the voice axis.
    assert.strictEqual(result.gate, 'pass');
    assert.ok(calls.length > 0, 'the judge really was called');
  });

  // ----------------------------------------------------------------

  test('the owner-picking judge is valid, and the profile arm that equals the originals is better', async () => {
    const judge = judgeStub();
    const result = await runEval(evalOpts({
      complete: rewriteStub().complete, judgeComplete: judge.complete, profile: PROFILE, judgeRetest: true,
    }));

    const voice = result.axes.voice;
    assert.strictEqual(voice.judge, 'valid');
    assert.strictEqual(voice.reason, null);
    assert.deepStrictEqual(voice.validity.supports, HELDOUT_COUNT, 'the original beats its neutral every time');
    assert.strictEqual(voice.validity.opposes, 0);
    assert.strictEqual(voice.validity.ties, 0);
    assert.ok(voice.validity.wilson_low > 0.5, `the reported bound clears chance (${voice.validity.wilson_low})`);
    assert.strictEqual(voice.profile_vs_pairs.verdict, 'better');
    assert.strictEqual(voice.profile_vs_pairs.supports, HELDOUT_COUNT);
    assert.strictEqual(voice.profile_vs_pairs.opposes, 0);
    // A deterministic judge agrees with itself on every item.
    assert.deepStrictEqual(voice.retest, { agree: HELDOUT_COUNT, of: HELDOUT_COUNT });
    // The per-item labels are labels only, in held-out order.
    assert.deepStrictEqual(result.items.map((item) => item.judge.profile_vs_pairs), new Array(HELDOUT_COUNT).fill('x'));
    assert.ok(JSON.stringify(result).length > 0);
  });

  test('swapping the arms turns the same judge into "worse"', async () => {
    const result = await runEval(evalOpts({
      complete: rewriteStub({ profileImproves: false }).complete, judgeComplete: judgeStub().complete, profile: PROFILE,
    }));
    const voice = result.axes.voice;
    assert.strictEqual(voice.judge, 'valid', 'validity is about the owner vs the neutral, not about the arms');
    assert.strictEqual(voice.profile_vs_pairs.verdict, 'worse');
    assert.strictEqual(voice.profile_vs_pairs.opposes, HELDOUT_COUNT);
    assert.deepStrictEqual(result.items.map((item) => item.judge.profile_vs_pairs), new Array(HELDOUT_COUNT).fill('y'));
  });

  // ---------------------------------------------------------------- (blindness)

  test('no judge prompt holds the profile, a rule, or one of the rewriter\'s k training pairs', async () => {
    const rewriter = rewriteStub();
    const judge = judgeStub();
    await runEval(evalOpts({ complete: rewriter.complete, judgeComplete: judge.complete, profile: PROFILE }));

    assert.ok(rewriter.calls.length >= 2, 'both arms were rewritten');
    const shown = new Set(rewriter.calls
      .flatMap((prompt) => [...prompt.matchAll(/^original: (.*)$/gm)].map((match) => match[1])));
    assert.strictEqual(shown.size, K, 'the rewriter was shown exactly k training originals');

    assert.ok(judge.calls.length >= 2, 'the judge was called for validity and for the comparison');
    // Wraps the validity pass with a no-references control call, so the calls split into
    // references passes and control passes; every one of them is still blind to the profile and the k
    // training pairs, and the control pass is a references pass with exactly its block removed.
    const withRefs = judge.calls.filter((content) => content.startsWith(REFERENCE_HEADER));
    const control = judge.calls.filter((content) => !content.startsWith(REFERENCE_HEADER));
    assert.ok(withRefs.length >= 2, 'the references passes ran (validity, then the comparison)');
    assert.ok(control.length >= 1, 'the no-references control ran too');
    for (const content of judge.calls) {
      assert.ok(!content.includes(PROFILE), 'the profile text never reaches the judge');
      for (const original of shown) assert.ok(!content.includes(original), `a k training pair leaked: ${original}`);
    }
    for (const content of withRefs) {
      const references = content.split('\n').filter((line) => line.startsWith('- ')).map((line) => line.slice(2));
      assert.strictEqual(references.length, JUDGE_REFS, 'exactly JUDGE_REFS references');
      for (const reference of references) {
        assert.ok(TRAIN_ORIGINALS.has(reference), `a reference must be a TRAIN original: ${reference}`);
      }
      // The held-out originals — what the judge is scoring — are never references.
      for (let index = 0; index < HELDOUT_COUNT; index += 1) {
        assert.ok(!references.includes(ownerText(100 + index)), 'a held-out original is never a reference');
      }
    }
    for (const content of control) {
      assert.ok(content.startsWith(JUDGE_CONTROL_INSTRUCTION), 'the control instruction is pinned verbatim');
      assert.strictEqual(content.split('\n').filter((line) => line.startsWith('- ')).length, 0, 'the control has no reference block');
    }
  });

  test('references are seeded, deduplicated and refuse to be fewer than JUDGE_REFS', () => {
    const pool = Array.from({ length: 20 }, (_, index) => ownerText(index)).concat([ownerText(0), '  ']);
    const refs = selectJudgeRefs(pool, []);
    assert.strictEqual(refs.length, JUDGE_REFS);
    assert.strictEqual(new Set(refs).size, JUDGE_REFS, 'no reference is repeated');
    assert.deepStrictEqual(refs, selectJudgeRefs(pool, []), 'SEED_JUDGE_REFS makes the draw reproducible');
    assert.ok(SEED_JUDGE_REFS !== SEED_JUDGE_ORDER);
    // The rewriter's own k pairs are excluded before the draw, so a rewrite that copies its prompt can
    // never be rewarded by a reference it was handed.
    const excluded = ownerText(0);
    assert.ok(!selectJudgeRefs(pool, [excluded]).includes(excluded));
    assert.strictEqual(selectJudgeRefs(Array.from({ length: JUDGE_REFS - 1 }, (_, index) => ownerText(index)), []), null,
      'fewer than JUDGE_REFS candidates is no reference set at all');
    assert.strictEqual(selectJudgeRefs(Array.from({ length: JUDGE_REFS }, (_, index) => ownerText(index)), []).length,
      JUDGE_REFS, 'exactly JUDGE_REFS candidates is the boundary that still works');
  });

  // ----------------------------------------------------------------

  test('the ONE acceptance rule lives in memory/accept-support.js and nowhere else', () => {
    const strip = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const file of ['memory/writing-eval.js', 'memory/writing-eval-judge.js']) {
      const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
      for (const pattern of [/wilsonLower\(/, />\s*0\.5/, />=\s*0\.5/]) {
        assert.strictEqual(pattern.test(source), false, `${file} must not re-express the acceptance rule (${pattern})`);
      }
      assert.strictEqual(/writing-profile/.test(strip(source)), false,
        `${file} must not require writing-profile.js: that edge is a require cycle (the rule is read from the leaf)`);
    }
    // The rule's own home is a LEAF: it requires nothing, so the eval and the profile can both read it
    // without a cycle, and there is no seam that could silently drop.
    const leaf = strip(fs.readFileSync(path.join(__dirname, '..', 'memory/accept-support.js'), 'utf8'));
    assert.strictEqual(/require\(/.test(leaf), false, 'memory/accept-support.js must require nothing');
    // writing-profile re-exports the SAME function, so every existing caller keeps importing it there.
    assert.strictEqual(require('../memory/writing-profile').acceptSupport, acceptSupport,
      'writing-profile.js must re-export the one rule unchanged');
    // The rule the eval reads is THE one: it answers with the bound it computed.
    assert.deepStrictEqual(acceptSupport({ supports: 9, discordant: 10 }),
      { ok: true, reason: null, wilson_low: acceptSupport({ supports: 9, discordant: 10 }).wilson_low });
    assert.strictEqual(acceptSupport({ supports: 0, discordant: 0 }).wilson_low, 0);
  });

  test('judge:false turns the voice axis off; omitting it keeps the judge live', async () => {
    const judge = judgeStub();
    const result = await runEval(evalOpts({
      complete: rewriteStub().complete, judgeComplete: judge.complete, profile: PROFILE, judge: false,
    }));
    assert.deepStrictEqual(result.axes.voice, { judge: 'off', reason: null });
    assert.strictEqual(judge.calls.length, 0, 'off means no judge call at all');
    assert.deepStrictEqual(Object.keys(result.items[0]), ['chrf'], 'and no per-item judge labels');
    // There is no rule to forget: a caller that does not ask for `judge: false` gets the live judge. The
    // ONE acceptance rule is required inside writing-eval.js, so no omitted seam can quietly disable it.
    const live = judgeStub();
    const on = await runEval(evalOpts({ complete: rewriteStub().complete, judgeComplete: live.complete, profile: PROFILE }));
    assert.strictEqual(on.axes.voice.judge, 'valid', 'omitting `judge` keeps the judge on');
    assert.ok(live.calls.length > 0, 'and it really calls the judge');
  });

  // ----------------------------------------------------------------

  test('two unusable replies make the judgment incomplete — never a verdict, and the gate is untouched', async () => {
    const judge = garbageStub();
    const result = await runEval(evalOpts({ complete: rewriteStub().complete, judgeComplete: judge.complete, profile: PROFILE }));

    assert.deepStrictEqual(result.axes.voice, { judge: 'incomplete', reason: 'judge_incomplete' });
    assert.ok(!('validity' in result.axes.voice));
    assert.ok(!result.items.some((item) => 'judge' in item), 'nothing is labelled when nothing was judged');
    // The first batch is tried twice (JUDGE_ATTEMPTS) and the run stops there: no second pass, no
    // comparison, and nothing spent on the remaining batches.
    assert.strictEqual(judge.calls.length, 2);
    assert.strictEqual(result.gate, 'pass', 'the chrF gate is unaffected by a failed judge');
  });

  test('fewer train pairs than k + JUDGE_REFS is too_few_refs, with no judge call', async () => {
    const judge = judgeStub();
    const result = await runEval(evalOpts({
      complete: rewriteStub().complete, judgeComplete: judge.complete, profile: PROFILE, pairsFile: thinPairsFile, n: 5,
    }));
    assert.deepStrictEqual(result.axes.voice, { judge: 'judge_invalid', reason: 'too_few_refs' });
    assert.strictEqual(judge.calls.length, 0, 'no reference set, no judge call');
  });

  // ---------------------------------------------------------------- the meta-test

  test('the meta-test: a length-biased judge cannot certify itself', async () => {
    // Precondition: on this fixture every owner original is SHORTER than its neutral, so the 80% length
    // preference is a systematic vote for the neutral, not for the author.
    for (let index = 0; index < HELDOUT_COUNT; index += 1) {
      assert.ok(ownerText(100 + index).length < neutralText(100 + index).length, 'the owner texts are the short side');
    }

    const biased = judgeStub({ lengthBias: 0.8 });
    const result = await runEval(evalOpts({ complete: rewriteStub().complete, judgeComplete: biased.complete, profile: PROFILE }));
    const voice = result.axes.voice;
    assert.strictEqual(voice.judge, 'judge_invalid', 'a length-biased judge must not validate itself');
    assert.strictEqual(voice.reason, 'support_not_above_chance');
    assert.ok(voice.validity.supports < voice.validity.opposes, 'the bias lands on the neutral side');
    assert.ok(!('profile_vs_pairs' in voice));

    // The same items and the same seam protocol, judged by a judge that reads who wrote what: valid.
    const honest = judgeStub();
    const control = await runEval(evalOpts({ complete: rewriteStub().complete, judgeComplete: honest.complete, profile: PROFILE }));
    assert.strictEqual(control.axes.voice.judge, 'valid');
    assert.strictEqual(control.axes.voice.validity.opposes, 0);
  });

  // ----------------------------------------------------------------

  test('a judge whose picks come from a cue both passes share is judge_invalid / refs_add_no_signal', async () => {
    // This judge always answers with the SHORTER candidate. On this fixture x (the owner's original) is
    // the short side on every item, so the validity pass accepts it — and the control pass (same items,
    // same length cue) picks exactly the same side, so the references moved nothing.
    const calls = [];
    const complete = async (messages) => {
      const content = String(messages[0].content);
      calls.push(content);
      return JSON.stringify(itemLines(content).map(([a, b]) => (a.length <= b.length ? 'A' : 'B')));
    };
    const result = await runEval(evalOpts({ complete: rewriteStub().complete, judgeComplete: complete, profile: PROFILE }));
    const voice = result.axes.voice;
    assert.strictEqual(voice.judge, 'judge_invalid');
    assert.strictEqual(voice.reason, 'refs_add_no_signal');
    assert.strictEqual(voice.validity.supports, HELDOUT_COUNT, 'it is right on the validity items');
    assert.strictEqual(voice.refs_gain.refs_only, 0, 'and equally right on the control items');
    assert.strictEqual(voice.refs_gain.control_only, 0);
    assert.strictEqual(voice.refs_gain.ok, false);
    assert.ok(!('profile_vs_pairs' in voice), 'an invalid judge certifies no comparison');
    assert.strictEqual(result.gate, 'pass', 'the chrF gate is untouched by the voice axis');
    assert.ok(calls.length > 0);
  });

  test('a judge that needs the references is valid, and the control prompt has no reference block', async () => {
    const judge = judgeStub();
    const result = await runEval(evalOpts({ complete: rewriteStub().complete, judgeComplete: judge.complete, profile: PROFILE }));
    const voice = result.axes.voice;
    assert.strictEqual(voice.judge, 'valid');
    assert.strictEqual(voice.reason, null);
    assert.strictEqual(voice.refs_gain.refs_only, HELDOUT_COUNT, 'the references moved every item');
    assert.strictEqual(voice.refs_gain.control_only, 0);
    assert.strictEqual(voice.refs_gain.ok, true);
    assert.ok(voice.refs_gain.wilson_low > 0.5);
    // The control prompt: the same items and reply line, and NO reference block.
    const control = judge.calls.filter((content) => content.startsWith(JUDGE_CONTROL_INSTRUCTION));
    assert.ok(control.length >= 1, 'the control pass ran');
    for (const content of control) {
      assert.strictEqual(content.split('\n').filter((line) => line.startsWith('- ')).length, 0, 'no reference block');
      assert.ok(!content.includes(REFERENCE_HEADER), 'the control header names no author');
      assert.ok(content.includes(JUDGE_REPLY_LINE), 'the reply line is unchanged');
    }
  });

  test('the control prompt is the references prompt with only the reference block removed', () => {
    assert.strictEqual(JUDGE_CONTROL_INSTRUCTION,
      'For each item, answer A or B: which one was more likely written by a person in their own words? Judge voice only; both say the same thing.');
    const items = [{ x: 'x text here', y: 'y text here' }];
    assert.deepStrictEqual(judgePairMessages([], items, ['x']), [{
      role: 'user',
      content: [
        JUDGE_CONTROL_INSTRUCTION, '', 'Item 1: A: x text here B: y text here', '', JUDGE_REPLY_LINE,
      ].join('\n'),
    }]);
    const withRefs = judgePairMessages(['ref one'], items, ['x']);
    assert.ok(withRefs[0].content.startsWith(`${REFERENCE_HEADER}\n- ref one\n\n`));
    assert.ok(withRefs[0].content.includes('which one was more likely written by the author of the reference messages?'));
  });

  // ----------------------------------------------------------------

  test('the cues are computed exactly from the judge\'s own picks', async () => {
    // The cue report of one pass, from hand-made picks.
    const items = [
      { x: 'aa', y: 'bbbb' },   // x shorter
      { x: 'cccccc', y: 'dd' }, // x longer
      { x: 'e', y: 'ff' },      // x shorter
      { x: 'gg', y: 'hh' },     // equal length
    ];
    assert.deepStrictEqual(
      cuesOf({ first: ['A', 'A', 'B', 'A'], second: ['A', 'B', 'B', 'A'], firstSide: ['x', 'y', 'x', 'y'] },
        items, ['x', 'y', 'tie', 'x']),
      { pass1_a_share: 0.75, pass2_a_share: 0.5, ties_locked: 1, picks_shorter: 0.6667, original_shorter_share: 0.5 },
    );

    // End to end: an all-"A" judge ties every item, so nothing is decided and both passes are all
    // "A"; x (the owner's original) is the shorter side on every held-out item of this fixture.
    const calls = [];
    const alwaysA = async (messages) => {
      calls.push(String(messages[0].content));
      return JSON.stringify(new Array(itemLines(calls[calls.length - 1]).length).fill('A'));
    };
    const result = await runEval(evalOpts({ complete: rewriteStub().complete, judgeComplete: alwaysA, profile: PROFILE }));
    assert.deepStrictEqual(result.axes.voice.cues, {
      pass1_a_share: 1, pass2_a_share: 1, ties_locked: HELDOUT_COUNT, picks_shorter: 0, original_shorter_share: 1,
    });
  });

  // ----------------------------------------------------------------

  test('judge_same_model compares the two seams\' reported models (null when either is silent)', async () => {
    const same = await runEval(evalOpts({
      complete: withModel(rewriteStub().complete, 'stub-model-x'),
      judgeComplete: withModel(judgeStub().complete, 'stub-model-x'),
      profile: PROFILE,
    }));
    assert.strictEqual(same.model, 'stub-model-x', 'the rewriter seam still reports its model');
    assert.strictEqual(same.axes.voice.judge_same_model, true);

    const different = await runEval(evalOpts({
      complete: withModel(rewriteStub().complete, 'stub-model-x'),
      judgeComplete: withModel(judgeStub().complete, 'stub-model-y'),
      profile: PROFILE,
    }));
    assert.strictEqual(different.axes.voice.judge_same_model, false);

    const silentJudge = await runEval(evalOpts({
      complete: withModel(rewriteStub().complete, 'stub-model-x'), judgeComplete: judgeStub().complete, profile: PROFILE,
    }));
    assert.strictEqual(silentJudge.axes.voice.judge_same_model, null, 'a bare-string judge names no model');

    const silentRewriter = await runEval(evalOpts({
      complete: rewriteStub().complete, judgeComplete: withModel(judgeStub().complete, 'stub-model-x'), profile: PROFILE,
    }));
    assert.strictEqual(silentRewriter.model, null);
    assert.strictEqual(silentRewriter.axes.voice.judge_same_model, null);
  });

  // ---------------------------------------------------------------- meta-test

  test('a length-cue judge passes the OLD validity rule on the same items and fails the new one', async () => {
    // The confound as a meta-test: this judge answers with the SHORTER candidate. On this fixture x
    // (the owner's original) is the shorter side on every item, so the validity pass alone accepts it —
    // the OLD rule reported `valid` off exactly these counts. The new rule reads the same counts, then
    // the control pass, which this judge answers identically, so the references carry no signal.
    const complete = async (messages) => {
      const content = String(messages[0].content);
      return JSON.stringify(itemLines(content).map(([a, b]) => (a.length <= b.length ? 'A' : 'B')));
    };
    const result = await runEval(evalOpts({ complete: rewriteStub().complete, judgeComplete: complete, profile: PROFILE }));
    const voice = result.axes.voice;

    const oldRule = acceptSupport({ supports: voice.validity.supports, discordant: voice.validity.supports + voice.validity.opposes });
    assert.strictEqual(oldRule.ok, true, 'the OLD validity rule accepted this judge on these items');
    assert.ok(voice.validity.wilson_low > 0.5);

    assert.strictEqual(voice.judge, 'judge_invalid', 'the new rule catches the confound');
    assert.strictEqual(voice.reason, 'refs_add_no_signal');
    assert.strictEqual(voice.refs_gain.refs_only + voice.refs_gain.control_only, 0, 'the references moved no item');
  });

  // ------------------------------------------------- (the validation reserve + the seam model)

  test('split:validation reserves the last JUDGE_REFS train pairs as the judge references', async () => {
    // train = TRAIN_COUNT = 40, k = K = 3: the validation pool is 40 - 3 - 12 = 25, and the reserved 12
    // are the whole reference pool once the k shown and the 25 scored items are removed.
    const rewriter = rewriteStub();
    const judge = judgeStub();
    const result = await runEval({
      register: 'message', split: 'validation', k: K, seed: 1, samples: 1, pairsFile,
      complete: rewriter.complete, judgeComplete: judge.complete,
    });
    assert.strictEqual(result.available, TRAIN_COUNT - K - JUDGE_REFS, 'available = train beyond k AND the reserve');
    assert.notStrictEqual(result.axes.voice.reason, 'too_few_refs', 'the reserve leaves the judge its references');

    const refs = judge.calls[0].split('\n').filter((line) => line.startsWith('- ')).map((line) => line.slice(2));
    assert.strictEqual(refs.length, JUDGE_REFS, 'the judge is shown exactly JUDGE_REFS references');
    const shown = new Set(rewriter.calls.flatMap((prompt) => [...prompt.matchAll(/^original: (.*)$/gm)].map((match) => match[1])));
    const scored = new Set(rewriter.calls.flatMap((prompt) => extractInputs(prompt)).map((text) => NEUTRAL_TO_ORIGINAL.get(text)));
    assert.strictEqual(shown.size, K, 'exactly k train originals are shown');
    assert.strictEqual(scored.size, TRAIN_COUNT - K - JUDGE_REFS, 'every validation item was scored');
    for (const reference of refs) {
      assert.ok(TRAIN_ORIGINALS.has(reference), `a reference is a TRAIN original: ${reference}`);
      assert.ok(!shown.has(reference), 'no shown pair is a reference');
      assert.ok(!scored.has(reference), 'no validation item is a reference');
    }
  });

  test('one pair short of the reserve refuses too_few_validation with no model call', async () => {
    const file = path.join(dir, 'thin-pairs.json');
    writePairs(file, K + JUDGE_REFS + 9, HELDOUT_COUNT); // MIN_HELDOUT (10) − 1 validation items
    const rewriter = rewriteStub();
    const judge = judgeStub();
    const result = await runEval({
      register: 'message', split: 'validation', k: K, seed: 1, pairsFile: file,
      complete: rewriter.complete, judgeComplete: judge.complete,
    });
    assert.strictEqual(result.gate, 'insufficient');
    assert.strictEqual(result.reason, 'too_few_validation');
    assert.strictEqual(result.n, 0);
    assert.strictEqual(rewriter.calls.length + judge.calls.length, 0, 'the refusal reaches no model');
  });

  test('a judge seam that names its model on .model is compared to the rewriter', async () => {
    // The rewriter-seam shape: a bare string reply with `.model` set on the seam itself.
    const namingJudge = () => { const stub = judgeStub(); stub.complete.model = 'm-judge'; return stub.complete; };
    const same = await runEval(evalOpts({ complete: withModel(rewriteStub().complete, 'm-judge'), judgeComplete: namingJudge() }));
    assert.strictEqual(same.axes.voice.judge_same_model, true, 'the seam .model is read next to the reply model');
    const different = await runEval(evalOpts({ complete: withModel(rewriteStub().complete, 'm-rw'), judgeComplete: namingJudge() }));
    assert.strictEqual(different.axes.voice.judge_same_model, false);
  });
});
