'use strict';

// The DELEGATE outcome rule — `labelDelegate` over the frozen facts literal, plus its two
// companions, `delegateFactsFromPayload` (the literal) and `landedOf` (the separate bit).
//
// This file is the rule's specification: TABLE is the whole decision surface written out by hand
// (terminal × generation × lead-edit overlap × failure class), and every expected label in it was
// read off the decision table rather than off the implementation. A row that changes here is a rule
// change, not a refactor, and needs the spec to move with it.
//
// Hermetic and pure: no brain, no CTM, no clock — label.js is a function of its argument.

const { test } = require('node:test');
const assert = require('node:assert/strict');

// The agent workspace directory, off the layout table (`memda` here, `packages/agent` in the OSS
// export): the touched-path fixture below is repository-relative.
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const AGENT_DIR = projectDirs()[NAME_TO_PROJECT.get('@memda/agent')];

const {
  DELEGATE_LABELS,
  LABEL_VERSION,
  LANDING_WINDOW_MS,
  STOPPED_FAILURE_CLASSES,
  TERMINAL_STATUSES,
  delegateFactsFromPayload,
  labelDelegate,
  landedOf,
} = require('../lib/helper-rules/label');

const LABEL_SET = new Set(DELEGATE_LABELS);

/** A minimal facts literal, so a row only has to name the fields its case turns on. */
function factsOf(overrides = {}) {
  return {
    terminal_status: 'report_ready',
    failure_class: null,
    generation: 1,
    report_source: 'report',
    report_citation_rows: 3,
    report_chars: 400,
    worker_spend_usd: 0.25,
    harness: 'codex',
    route: 'route-a',
    model: 'model-a',
    worker_profile: 'implementation',
    task: { class: 'implement', size: 'M', risk: 'low', files_n: 2 },
    touched_paths_n: 2,
    touched_paths_sha: 'cafe',
    lead_edits_after_terminal_n: 0,
    lead_edits_overlap_n: 0,
    landing: null,
    opened_at: 1770000000000,
    terminal_at: 1770000600000,
    abandoned_at: null,
    ...overrides,
  };
}

// --- The decision table ---------------------------------------------------------
//
// Each row is [terminal_status, generation, lead_edits_overlap_n, failure_class, expected label].
// The three dimensions of the fixture the brief names — terminal, generation {null,1,2,3},
// overlap {null,0,>=1} — are the first three, crossed exhaustively below; `failure_class` is the
// fourth dimension, which only ever moves a row toward `failed` (the budget/stopped clause).
const TABLE = [
  // report_ready / exited carry the same table: both are "the worker finished and reported".
  // --- terminal report_ready ---
  ['report_ready', null, null, null, 'unmeasured'],
  ['report_ready', null, 0, null, 'unmeasured'],
  ['report_ready', null, 1, null, 'redone'],
  ['report_ready', 1, null, null, 'unmeasured'],
  ['report_ready', 1, 0, null, 'accepted'],
  ['report_ready', 1, 2, null, 'redone'],
  ['report_ready', 2, null, null, 'reworked'],
  ['report_ready', 2, 0, null, 'reworked'],
  ['report_ready', 2, 3, null, 'redone'],
  ['report_ready', 3, null, null, 'reworked'],
  ['report_ready', 3, 0, null, 'reworked'],
  ['report_ready', 3, 1, null, 'redone'],
  // --- terminal exited ---
  ['exited', null, null, null, 'unmeasured'],
  ['exited', null, 0, null, 'unmeasured'],
  ['exited', null, 1, null, 'redone'],
  ['exited', 1, null, null, 'unmeasured'],
  ['exited', 1, 0, null, 'accepted'],
  ['exited', 1, 5, null, 'redone'],
  ['exited', 2, null, null, 'reworked'],
  ['exited', 2, 0, null, 'reworked'],
  ['exited', 2, 1, null, 'redone'],
  ['exited', 3, null, null, 'reworked'],
  ['exited', 3, 0, null, 'reworked'],
  ['exited', 4, 9, null, 'redone'],
  ['exited', 3, 1, null, 'redone'],
  // --- terminal failed: the strongest signal, decidable without any path facts ---
  ['failed', null, null, null, 'failed'],
  ['failed', null, 0, null, 'failed'],
  ['failed', null, 1, null, 'failed'],
  ['failed', 1, null, null, 'failed'],
  ['failed', 1, 0, null, 'failed'],
  ['failed', 1, 1, null, 'failed'],
  ['failed', 2, null, null, 'failed'],
  ['failed', 2, 0, null, 'failed'],
  ['failed', 2, 4, null, 'failed'],
  ['failed', 3, null, null, 'failed'],
  ['failed', 3, 0, null, 'failed'],
  ['failed', 3, 2, null, 'failed'],
  // --- terminal unknown (null): no rule covers it, so it measures nothing ---
  [null, null, null, null, 'unmeasured'],
  [null, null, 0, null, 'unmeasured'],
  [null, null, 1, null, 'unmeasured'],
  [null, 1, null, null, 'unmeasured'],
  [null, 1, 0, null, 'unmeasured'],
  [null, 1, 1, null, 'unmeasured'],
  [null, 2, null, null, 'unmeasured'],
  [null, 2, 0, null, 'unmeasured'],
  [null, 2, 3, null, 'unmeasured'],
  [null, 3, null, null, 'unmeasured'],
  [null, 3, 0, null, 'unmeasured'],
  [null, 3, 1, null, 'unmeasured'],
  // --- The failure-class clause: budget/stopped is `failed` unless a later generation says the
  // lead came back and finished the work. ---
  ['report_ready', null, 0, 'budget', 'failed'],
  ['report_ready', 1, 0, 'budget', 'failed'],
  ['report_ready', 2, 0, 'budget', 'reworked'],
  ['report_ready', null, 0, 'stopped', 'failed'],
  ['report_ready', 1, 0, 'stopped', 'failed'],
  ['report_ready', 2, 1, 'stopped', 'redone'],
  ['exited', 1, 0, 'budget', 'failed'],
  ['exited', 3, 0, 'stopped', 'reworked'],
  [null, null, 0, 'budget', 'failed'],
  [null, 1, 0, 'stopped', 'failed'],
  [null, 2, 0, 'budget', 'unmeasured'],
  // A failure class outside the set is not a failure signal at all.
  ['report_ready', 1, 0, 'error', 'accepted'],
  ['report_ready', 2, 0, 'timeout', 'reworked'],
  // A terminal spelling CTM never sends is unknown, not `failed`.
  ['weird', 1, 0, null, 'unmeasured'],
];

/** The landing axis of the fixture: the label never reads it, `landedOf` only ever does. */
const LANDING_CASES = [
  { name: 'no landing record', landing: null, expected: null },
  {
    name: 'landed 10 minutes after the terminal',
    landing: { job_id: 'j1', state: 'landed', verdict: 'ok', tip: 'abc', landed_at: 1770000600000 + 600_000 },
    expected: 1,
  },
  {
    name: 'landed at the very end of the window',
    landing: { job_id: 'j2', state: 'landed', verdict: 'ok', tip: 'abc', landed_at: 1770000600000 + LANDING_WINDOW_MS },
    expected: 1,
  },
  {
    name: 'landed one millisecond past the window',
    landing: { job_id: 'j3', state: 'landed', verdict: 'ok', tip: 'abc', landed_at: 1770000600000 + LANDING_WINDOW_MS + 1 },
    expected: 0,
  },
  {
    name: 'landed before the worker even finished',
    landing: { job_id: 'j4', state: 'landed', verdict: 'ok', tip: 'abc', landed_at: 1770000600000 - 1000 },
    expected: 0,
  },
  {
    name: 'a landing job that did not land',
    landing: { job_id: 'j5', state: 'rejected', verdict: 'conflict', tip: null, landed_at: null },
    expected: 0,
  },
  {
    name: 'a landing job still in flight',
    landing: { job_id: 'j6', state: 'pending', verdict: null, tip: null, landed_at: null },
    expected: 0,
  },
  {
    name: 'landed with no timestamp at all',
    landing: { job_id: 'j7', state: 'landed', verdict: 'ok', tip: 'abc', landed_at: null },
    expected: 0,
  },
];

test('the decision table is a real fixture, and every row labels as the rule says', () => {
  assert.ok(TABLE.length >= 60, `the fixture must carry at least 60 rows, not ${TABLE.length}`);
  // The three dimensions the brief names are fully crossed: 4 terminals × 4 generations ×
  // 3 overlaps = 48 combinations, each present at least once (the failure-class rows repeat some).
  // `>= 1` is ONE class: a row may spell it 1, 2 or 9, and the fixture must still cover the class.
  const overlapClass = (overlap) => (overlap === null ? 'null' : (overlap === 0 ? '0' : '>=1'));
  const crossed = new Set(TABLE.map(([terminal, generation, overlap]) => `${terminal}|${generation}|${overlapClass(overlap)}`));
  for (const terminal of [null, 'report_ready', 'exited', 'failed']) {
    for (const generation of [null, 1, 2, 3]) {
      for (const overlap of [null, 0, '>=1']) {
        const combo = `${terminal}|${generation}|${overlap}`;
        assert.ok(crossed.has(combo), `the fixture is missing the combination ${combo}`);
      }
    }
  }

  for (const [terminal, generation, overlap, failureClass, expected] of TABLE) {
    const facts = factsOf({ terminal_status: terminal, generation, lead_edits_overlap_n: overlap, failure_class: failureClass });
    const actual = labelDelegate(facts);
    assert.equal(
      actual,
      expected,
      `terminal=${terminal} generation=${generation} overlap=${overlap} failure_class=${failureClass}`,
    );
    assert.ok(LABEL_SET.has(actual), 'a label outside DELEGATE_LABELS is a contract break');
  }
});

test("the fourth axis — `touched_paths_n` unknown is `unmeasured`, never an optimistic `accepted`", () => {
  const unknownPaths = { touched_paths_n: null };
  // A first-generation clean terminal cannot be CALLED accepted when the path set it was checked
  // against is missing (an incomplete path set must never read as accepted).
  assert.equal(labelDelegate(factsOf({ ...unknownPaths })), 'unmeasured');
  // …but the signals that do not need the path set still stand: a later generation and a failure.
  assert.equal(labelDelegate(factsOf({ ...unknownPaths, generation: 2 })), 'reworked');
  assert.equal(labelDelegate(factsOf({ ...unknownPaths, terminal_status: 'failed' })), 'failed');
  assert.equal(labelDelegate(factsOf({ ...unknownPaths, failure_class: 'budget' })), 'failed');
  // A KNOWN empty path set is a measurement: nothing was touched, so nothing was violated.
  assert.equal(labelDelegate(factsOf({ touched_paths_n: 0 })), 'accepted');
  // An overlap of 1 is redone whether or not the count travelled with it.
  assert.equal(labelDelegate(factsOf({ ...unknownPaths, lead_edits_overlap_n: 1 })), 'redone');
});

test('the landing axis never moves the label, and landedOf answers it on every row', () => {
  for (const [terminal, generation, overlap, failureClass, expected] of TABLE) {
    for (const landingCase of LANDING_CASES) {
      const facts = factsOf({
        terminal_status: terminal,
        generation,
        lead_edits_overlap_n: overlap,
        failure_class: failureClass,
        landing: landingCase.landing,
      });
      assert.equal(labelDelegate(facts), expected, `landing must not change the label (${landingCase.name})`);
      assert.equal(landedOf(facts), landingCase.expected, `landedOf: ${landingCase.name}`);
    }
  }
});

test('labelDelegate is total: no input throws, and none leaves the label set', () => {
  const junk = [
    undefined, null, 0, 1, '', 'nonsense', [], [1, 2], true, false,
    () => {}, new Map(), Symbol('x'), 12n,
    {}, { terminal_status: 42, generation: 'x', lead_edits_overlap_n: {}, failure_class: [] },
    { terminal_status: 'report_ready', generation: -1, lead_edits_overlap_n: -1 },
    { terminal_status: 'report_ready', generation: 1.9, lead_edits_overlap_n: 0.4 },
    { terminal_status: 'report_ready', generation: Number.NaN, lead_edits_overlap_n: Number.POSITIVE_INFINITY },
    { terminal_status: 'report_ready', generation: '2', lead_edits_overlap_n: '1' },
    { terminal_status: 'REPORT_READY', generation: 1, lead_edits_overlap_n: 0 },
    { get terminal_status() { throw new Error('boom'); } },
  ];
  for (const input of junk) {
    let label;
    assert.doesNotThrow(() => { label = labelDelegate(input); }, `labelDelegate threw on ${String(input)}`);
    assert.ok(LABEL_SET.has(label), `${String(label)} is outside DELEGATE_LABELS`);
  }
  // A numeric string is the same measurement as its number (the payload may spell counts as text).
  assert.equal(labelDelegate(factsOf({ generation: '3', lead_edits_overlap_n: 0 })), 'reworked');
  assert.equal(labelDelegate(factsOf({ generation: '1', lead_edits_overlap_n: '0' })), 'accepted');
});

test('labelDelegate: the rule reads the facts it names and nothing else', () => {
  // report_citation_rows / report_chars / harness / spend are NOT inputs to the outcome label —
  // they are facts the panel shows. A row differing only there keeps its label.
  const base = factsOf();
  const stripped = factsOf({ report_citation_rows: null, report_chars: null, harness: null, worker_spend_usd: null });
  assert.equal(labelDelegate(base), labelDelegate(stripped));
  assert.equal(labelDelegate(base), 'accepted');
  // `unmeasured` is honest about the unknown: a null overlap is not a zero.
  assert.equal(labelDelegate(factsOf({ lead_edits_overlap_n: null })), 'unmeasured');
  assert.equal(labelDelegate(factsOf({ generation: null })), 'unmeasured');
  assert.equal(labelDelegate(factsOf({ terminal_status: null })), 'unmeasured');
});

test('delegateFactsFromPayload: the fact literal, filled from the payload under both spellings', () => {
  const payload = {
    status: 'report_ready',
    failure_class: 'budget',
    generation: 2,
    report_source: 'report',
    report_citation_rows: 7,
    report_chars: 1234,
    spend: { usd: 0.5 },
    harness: 'codex',
    route: 'route-a',
    model: 'model-a',
    worker_profile: 'review',
    task: { class: 'debug', size: 'S', risk: 'high', files: ['a.js', 'b.js'] },
    touched_paths: ['packages/agent/a.js'],
    touched_paths_sha: 'deadbeef',
    lead_edits_after_terminal_n: 2,
    lead_edits_overlap_n: 1,
    landing: { job_id: 'j1', state: 'landed', verdict: 'ok', tip: 'abc', landed_at: 1770000600000 },
    terminal_at: 1770000600000,
  };
  const facts = delegateFactsFromPayload(payload, { opened_at: 1770000000000, abandoned_at: null });
  assert.deepEqual(facts, {
    terminal_status: 'report_ready',
    failure_class: 'budget',
    generation: 2,
    report_source: 'report',
    report_citation_rows: 7,
    report_chars: 1234,
    worker_spend_usd: 0.5,
    harness: 'codex',
    route: 'route-a',
    model: 'model-a',
    worker_profile: 'review',
    task: { class: 'debug', size: 'S', risk: 'high', files_n: 2 },
    touched_paths_n: 1,
    touched_paths_sha: 'deadbeef',
    lead_edits_after_terminal_n: 2,
    lead_edits_overlap_n: 1,
    landing: { job_id: 'j1', state: 'landed', verdict: 'ok', tip: 'abc', landed_at: 1770000600000 },
    opened_at: 1770000000000,
    terminal_at: 1770000600000,
    abandoned_at: null,
    // The five launch features, filled from the payload (`task_summary`
    // reads the card's own `task.summary`, so this fixture's card carries none).
    task_summary: null,
    brief_chars: null,
    exit_code: null,
    tool_counts: null,
    lead_session_id: null,
  });
  // The whole literal is labelled by the same rule the store runs on the close path.
  assert.equal(labelDelegate(facts), 'redone');
  // Keys are stable — a rename silently blanks a column, so the key set is pinned.
  assert.deepEqual(Object.keys(facts), [
    'terminal_status', 'failure_class', 'generation', 'report_source', 'report_citation_rows',
    'report_chars', 'worker_spend_usd', 'harness', 'route', 'model', 'worker_profile', 'task',
    'touched_paths_n', 'touched_paths_sha', 'lead_edits_after_terminal_n', 'lead_edits_overlap_n',
    'landing', 'opened_at', 'terminal_at', 'abandoned_at',
    'task_summary', 'brief_chars', 'exit_code', 'tool_counts', 'lead_session_id',
  ]);
});

test('delegateFactsFromPayload: an absent field is null, never undefined, and `extra` wins', () => {
  const empty = delegateFactsFromPayload(null);
  assert.deepEqual(empty, {
    terminal_status: null,
    failure_class: null,
    generation: null,
    report_source: null,
    report_citation_rows: null,
    report_chars: null,
    worker_spend_usd: null,
    harness: null,
    route: null,
    model: null,
    worker_profile: null,
    task: { class: null, size: null, risk: null, files_n: null },
    touched_paths_n: null,
    touched_paths_sha: null,
    lead_edits_after_terminal_n: null,
    lead_edits_overlap_n: null,
    landing: null,
    opened_at: null,
    terminal_at: null,
    abandoned_at: null,
    task_summary: null,
    brief_chars: null,
    exit_code: null,
    tool_counts: null,
    lead_session_id: null,
  });
  for (const value of Object.values(empty)) {
    assert.notEqual(value, undefined);
  }

  // The close path merges the stored facts under the incoming payload: `extra` is the stored side.
  const merged = delegateFactsFromPayload(
    { terminal_status: 'report_ready', generation: 1, opened_at: null, lead_edits_overlap_n: 0 },
    {
      opened_at: 1770000000000,
      route: 'route-a',
      model: 'model-a',
      worker_profile: 'implementation',
      task: { class: 'implement' },
      touched_paths: [`${AGENT_DIR}/lib/helper-rules/label.js`],
    },
  );
  assert.equal(merged.opened_at, 1770000000000, 'the stored opened_at fills the payload null');
  assert.equal(merged.route, 'route-a');
  assert.equal(merged.touched_paths_n, 1, 'a stored touched-path array is a count, not a list');
  assert.deepEqual(merged.task, { class: 'implement', size: null, risk: null, files_n: null });
  assert.equal(labelDelegate(merged), 'accepted');
  // …and without the path set the same row is unmeasured: the close path must carry one.
  assert.equal(labelDelegate(delegateFactsFromPayload({ terminal_status: 'report_ready', generation: 1, lead_edits_overlap_n: 0 })), 'unmeasured');

  // Both spellings of the terminal and of the failure class are read.
  assert.equal(delegateFactsFromPayload({ terminal_status: 'exited' }).terminal_status, 'exited');
  assert.equal(delegateFactsFromPayload({ status: 'exited' }).terminal_status, 'exited');
  assert.equal(delegateFactsFromPayload({ failure: { class: 'stopped' } }).failure_class, 'stopped');
  // An unknown terminal or report source is normalised away rather than stored as a fact.
  assert.equal(delegateFactsFromPayload({ status: 'working' }).terminal_status, null);
  assert.equal(delegateFactsFromPayload({ report_source: 'guess' }).report_source, null);
  // A spend the payload spells as a string is not a measurement.
  assert.equal(delegateFactsFromPayload({ spend: { usd: '0.5' } }).worker_spend_usd, null);
  assert.equal(delegateFactsFromPayload({ worker_spend_usd: 0.75 }).worker_spend_usd, 0.75);
});

// --- The five launch features ---------------------------

/**
 * The labels of the decision fixture, captured from the pre-change tree (the rule must not move):
 *
 *   node -e "$(sed -n '/^const TABLE = \[/,/^\];/p' packages/agent/tests/helper-rules-label-delegate.test.js)"
 *
 * (the capture script that produced this array, run before the change, is quoted in the task
 * report: it reads TABLE out of this file and maps it through labelDelegate with `factsOf`).
 */
const PRE_CHANGE_LABELS = [
  'unmeasured', 'unmeasured', 'redone', 'unmeasured', 'accepted', 'redone', 'reworked', 'reworked',
  'redone', 'reworked', 'reworked', 'redone', 'unmeasured', 'unmeasured', 'redone', 'unmeasured',
  'accepted', 'redone', 'reworked', 'reworked', 'redone', 'reworked', 'reworked', 'redone',
  'redone', 'failed', 'failed', 'failed', 'failed', 'failed', 'failed', 'failed', 'failed', 'failed',
  'failed', 'failed', 'failed', 'unmeasured', 'unmeasured', 'unmeasured', 'unmeasured', 'unmeasured',
  'unmeasured', 'unmeasured', 'unmeasured', 'unmeasured', 'unmeasured', 'unmeasured', 'unmeasured',
  'failed', 'failed', 'reworked', 'failed', 'failed', 'redone', 'failed', 'reworked', 'failed',
  'failed', 'unmeasured', 'accepted', 'reworked', 'unmeasured',
];

test('the decision fixture labels are byte-identical to the pre-change capture', () => {
  assert.equal(PRE_CHANGE_LABELS.length, TABLE.length, 'the capture covers the whole fixture');
  assert.deepEqual(
    TABLE.map(([terminal_status, generation, lead_edits_overlap_n, failure_class]) =>
      labelDelegate(factsOf({ terminal_status, generation, lead_edits_overlap_n, failure_class }))),
    PRE_CHANGE_LABELS,
  );
  // …and the five new keys are not inputs: filling every one of them moves no label.
  const decorated = factsOf({
    task_summary: 'x'.repeat(120), brief_chars: 4200, exit_code: 1,
    tool_counts: { Read: 3, Bash: 9 }, lead_session_id: 'L1',
  });
  assert.equal(labelDelegate(decorated), labelDelegate(factsOf()));
  assert.equal(labelDelegate(decorated), 'accepted');
});

test('the five launch features are frozen with their caps, and garbage never throws', () => {
  const facts = delegateFactsFromPayload({
    status: 'report_ready',
    exitCode: 0,
    tool_counts: { Read: 3, Bash: 9, Edit: 2 },
    brief_chars: 4200,
    task: { class: 'implement', summary: 'x'.repeat(200) },
    lead_session_id: 'L1',
  });
  assert.equal(facts.exit_code, 0);
  assert.deepEqual(facts.tool_counts, { Bash: 9, Read: 3, Edit: 2 });
  assert.equal(facts.brief_chars, 4200);
  assert.equal(facts.task_summary.length, 120, 'the summary is truncated to its 120-char schema cap');
  assert.equal(facts.task_summary, 'x'.repeat(120));
  assert.equal(facts.lead_session_id, 'L1');
  // The camelCase spellings are read too (CTM and the MCP result differ on the terminal payload).
  const camel = delegateFactsFromPayload({ exit_code: 3, briefChars: 12, task_summary: 'short' });
  assert.equal(camel.exit_code, 3);
  assert.equal(camel.brief_chars, 12);
  assert.equal(camel.task_summary, 'short');

  // 20 names: only the 16 largest by count survive (ties by name ascending).
  const many = {};
  for (let i = 0; i < 20; i += 1) many[`Tool${i}`] = i;
  const capped = delegateFactsFromPayload({ tool_counts: many }).tool_counts;
  assert.equal(Object.keys(capped).length, 16);
  assert.deepEqual(
    Object.keys(capped).sort(),
    Array.from({ length: 16 }, (_, i) => `Tool${i + 4}`).sort(),
    'the four smallest counts are dropped',
  );
  assert.deepEqual(Object.keys(capped).slice(0, 2), ['Tool19', 'Tool18'], 'largest count first');
  assert.deepEqual(
    Object.keys(delegateFactsFromPayload({ tool_counts: { B: 5, A: 5, C: 6 } }).tool_counts),
    ['C', 'A', 'B'],
    'ties break by name ascending',
  );
  // Non-integer / negative counts are dropped; `{}` is a real answer, an absent key is not.
  assert.deepEqual(delegateFactsFromPayload({ tool_counts: { Read: 3.5, Bash: -1, Edit: 2, Grep: '4' } }).tool_counts, { Edit: 2 });
  assert.deepEqual(delegateFactsFromPayload({ tool_counts: {} }).tool_counts, {});
  assert.equal(delegateFactsFromPayload({}).tool_counts, null);

  // Garbage is null for each, never a throw.
  const junk = delegateFactsFromPayload({ tool_counts: 'x', exitCode: 'a', brief_chars: -1 });
  assert.equal(junk.tool_counts, null);
  assert.equal(junk.exit_code, null);
  assert.equal(junk.brief_chars, null);
  for (const value of [undefined, null, 'x', 7, true, [], [['Read', 1]], () => {}]) {
    assert.doesNotThrow(() => delegateFactsFromPayload({ tool_counts: value, exit_code: value, brief_chars: value, task_summary: value, lead_session_id: value }));
    assert.equal(delegateFactsFromPayload({ tool_counts: value }).tool_counts, null, `tool_counts ${String(value)}`);
  }
  assert.equal(delegateFactsFromPayload({ tool_counts: [] }).tool_counts, null, 'an array is not a name→count object');
  // An object whose every count is unusable is still an object: nothing counted, nothing unknown.
  assert.deepEqual(delegateFactsFromPayload({ tool_counts: { a: null, b: {}, c: -2, d: 1.5 } }).tool_counts, {});

  // No string the literal freezes is longer than 120 chars.
  for (const [key, value] of Object.entries(facts)) {
    if (typeof value === 'string') assert.ok(value.length <= 120, `${key} holds ${value.length} chars`);
  }
  // A tool name is truncated to 64 chars rather than dropped.
  const longName = 'n'.repeat(200);
  assert.deepEqual(Object.keys(delegateFactsFromPayload({ tool_counts: { [longName]: 1 } }).tool_counts), ['n'.repeat(64)]);
});

test('landedOf: 1 for a landing inside the window, 0 when a record says otherwise, null when there is none', () => {
  const facts = factsOf();
  for (const landingCase of LANDING_CASES) {
    assert.equal(landedOf({ ...facts, landing: landingCase.landing }), landingCase.expected, landingCase.name);
  }
  // A landing is not a label: the launch above is `accepted` whether or not it landed.
  assert.equal(labelDelegate(facts), 'accepted');

  // No terminal timestamp is no window — the bit is a measured zero, not an unknown.
  assert.equal(landedOf({ terminal_at: null, landing: { state: 'landed', landed_at: 1770000600000 } }), 0);
  // A landing timestamp given as an ISO string is the same instant as its millisecond form.
  assert.equal(
    landedOf({ terminal_at: 1770000600000, landing: { state: 'landed', landed_at: new Date(1770000600000 + 60_000).toISOString() } }),
    1,
  );
  for (const junk of [undefined, null, 0, 'x', [], { landing: 'landed' }, { landing: 7 }]) {
    assert.doesNotThrow(() => landedOf(junk));
  }
  assert.equal(landedOf({ landing: 'landed' }), null, 'a non-record landing is no evidence at all');
});

test('the delegate contract constants are pinned', () => {
  assert.equal(LABEL_VERSION, 3);
  assert.deepEqual([...DELEGATE_LABELS], ['accepted', 'reworked', 'redone', 'failed', 'unmeasured']);
  assert.deepEqual([...STOPPED_FAILURE_CLASSES].sort(), ['budget', 'stopped']);
  assert.deepEqual([...TERMINAL_STATUSES].sort(), ['exited', 'failed', 'report_ready']);
  assert.equal(LANDING_WINDOW_MS, 48 * 60 * 60 * 1000);
});
