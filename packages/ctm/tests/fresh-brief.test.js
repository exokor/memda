'use strict';

// @test-inputs: ../lib/handoff/fresh-brief.js

//
// The FRESH-BRIEF BUILDER — the pure function whose rendered bytes a fresh strong-model worker is
// launched with. Covers the shape and refusals, the tier order, the look-out derivation,
// the byte cap, and that the brief's `## Files owned` passes the repo's own owned-files parser
// and has no model-id literal in the module source outside comments (pure — no fs/child_process/db).
//
// Tier: unit. Pure functions only — no DB, no git, no temp dirs, no clock.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { buildFreshBrief, lookOutPoints, FRESH_BRIEF_MAX_BYTES, layered } = require('../lib/handoff/fresh-brief');
const { ownedPaths } = require('../lib/session-create/worker-brief');

const MODULE_PATH = path.join(__dirname, '..', 'lib', 'handoff', 'fresh-brief.js');
const REPO_ROOT = path.join(__dirname, '..');
const SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');

const CTX = [
  '### Lane scope',
  'Fix the flaky checkout retry.',
  '',
  '### Done criteria',
  '- retry is deterministic',
  '- focused tests pass',
].join('\n');

/** A minimal valid input; each case overrides the field it exercises. */
function inputOf(overrides = {}) {
  return {
    laneTitle: 'checkout-retry',
    contextMd: CTX,
    ownedPaths: ['lib/checkout.js', 'tests/checkout.test.js'],
    state: { branch: 'impl/checkout-retry', mergeBase: 'aaa111', head: 'bbb222', diffPath: '.ctm-checkpoint/final-bbb222.diff' },
    findings: [],
    commitSubjects: [],
    landingReds: [],
    trigger: 'T4',
    ...overrides,
  };
}

// ------------------------------------------------------------------------------------------
// The signature and return shape, and the `fresh_brief_input` refusals.

test('a valid input returns the expected shape', () => {
  const out = buildFreshBrief(inputOf());
  assert.equal(typeof out.text, 'string');
  assert.equal(typeof out.bytes, 'number');
  assert.equal(typeof out.truncated, 'boolean');
  assert.ok(Array.isArray(out.lookOut));
  assert.equal(typeof out.openFindings, 'number');
  assert.equal(out.bytes, Buffer.byteLength(out.text, 'utf8'));
  assert.equal(out.truncated, false);
  assert.equal(out.openFindings, 0);
  assert.deepEqual(out.lookOut, []);
  assert.ok(out.text.startsWith('# Fresh takeover — checkout-retry\n'), 'starts with the H1 + lane title');
  assert.ok(out.text.endsWith('\n'));
  // The exact section headings, in order.
  for (const heading of ['## Your job', '## Report', '## Task and done criteria', '## Files owned', '## Current state', '## Open review findings']) {
    assert.ok(out.text.includes(`${heading}\n`), `renders ${heading}`);
  }
  // The look-out section is omitted when empty.
  assert.ok(!out.text.includes('## Look-out points'));
  // contextMd is rendered verbatim.
  assert.ok(out.text.includes(CTX));
  assert.ok(out.text.includes('HEAD of this worktree is that head'));
  assert.ok(out.text.includes('.ctm-checkpoint/final-bbb222.diff'));
  assert.ok(out.text.includes('Trigger: T4.'));
});

test('missing contextMd, state.head, state.diffPath or ownedPaths throws fresh_brief_input', () => {
  const cases = [
    inputOf({ contextMd: undefined }),
    inputOf({ contextMd: '' }),
    inputOf({ state: { branch: 'b', mergeBase: 'm', diffPath: 'd', head: undefined } }),
    inputOf({ state: { branch: 'b', mergeBase: 'm', head: 'h', diffPath: null } }),
    inputOf({ state: undefined }),
    inputOf({ ownedPaths: undefined }),
    inputOf({ ownedPaths: [] }),
    inputOf({ ownedPaths: 'lib/checkout.js' }),
  ];
  for (const bad of cases) {
    assert.throws(() => buildFreshBrief(bad), (error) => {
      assert.ok(error instanceof TypeError, 'is a TypeError');
      assert.equal(error.code, 'fresh_brief_input');
      return true;
    });
  }
});

// ------------------------------------------------------------------------------------------
// Static < task < turn, asserted via `layered`'s tierOffsets and the rendered order.

test('layered tierOffsets obey static < task < turn and reject a backwards tier', () => {
  const { text, tierOffsets } = layered([
    { tier: 'static', text: 'S' },
    { tier: 'task', text: 'T' },
    { tier: 'turn', text: 'U' },
  ]);
  assert.equal(text, 'S\n\nT\n\nU\n');
  assert.equal(tierOffsets.static, 0);
  assert.equal(tierOffsets.task, 3);
  assert.equal(tierOffsets.turn, 6);
  assert.ok(tierOffsets.static < tierOffsets.task && tierOffsets.task < tierOffsets.turn);

  // An absent tier is -1; empty-text sections are skipped and do not move an offset.
  const skipped = layered([{ tier: 'static', text: 'S' }, { tier: 'task', text: '' }, { tier: 'turn', text: 'U' }]);
  assert.equal(skipped.text, 'S\n\nU\n');
  assert.equal(skipped.tierOffsets.task, -1);
  assert.equal(skipped.tierOffsets.turn, 3);

  // A titled section renders `## ${title}\n${text}`.
  const titled = layered([{ tier: 'static', title: 'Hello', text: 'body' }]);
  assert.equal(titled.text, '## Hello\nbody\n');

  // Backwards tier and unknown tier are refused by code.
  assert.throws(() => layered([{ tier: 'turn', text: 'U' }, { tier: 'static', text: 'S' }]), (error) => error.code === 'prompt_layout_order');
  assert.throws(() => layered([{ tier: 'nope', text: 'x' }]), (error) => error.code === 'prompt_layout_tier');
});

test('the rendered brief places static before task before turn', () => {
  const out = buildFreshBrief(inputOf({ findings: [{ id: 'F1', severity: 'blocking', status: 'new', round: 1, file: 'lib/checkout.js', line: 3, text: 'bug' }] }));
  const iJob = out.text.indexOf('## Your job');
  const iTask = out.text.indexOf('## Task and done criteria');
  const iTurn = out.text.indexOf('## Current state');
  assert.ok(iJob >= 0 && iTask > iJob && iTurn > iTask, 'static < task < turn in the rendered text');
  assert.ok(out.text.indexOf('## Report') < iTask, 'Report is static tier');
  assert.ok(out.text.indexOf('## Files owned') < iTurn, 'Files owned is task tier');
});

// ------------------------------------------------------------------------------------------
// Look-out derivation, each rule and the empty case.

test('empty input gives an empty look-out list', () => {
  assert.deepEqual(lookOutPoints(), []);
  assert.deepEqual(lookOutPoints({}), []);
  assert.deepEqual(lookOutPoints({ findings: [], commitSubjects: [], landingReds: [] }), []);
});

test('a finding persisting after a fix gives "survived k fix attempt(s)"', () => {
  const withHistory = lookOutPoints({
    findings: [{ id: 'F1-1', severity: 'blocking', status: 'persisting', round: 1, text: 'still flaky', history: [{ round: 1, status: 'new' }, { round: 2, status: 'persisting' }] }],
  });
  assert.deepEqual(withHistory, ['F1-1 survived 1 fix attempt(s): still flaky']);

  // Three later open rounds count as three attempts survived.
  const many = lookOutPoints({
    findings: [{ id: 'F1-2', status: 'persisting', round: 1, text: 'x', history: [{ round: 1, status: 'new' }, { round: 2, status: 'persisting' }, { round: 3, status: 'persisting' }, { round: 4, status: 'persisting' }] }],
  });
  assert.deepEqual(many, ['F1-2 survived 3 fix attempt(s): x']);

  // With no history (the real ledger shape) a `persisting` status still yields k = 1.
  const noHistory = lookOutPoints({
    findings: [{ findingId: 'F1-3', status: 'persisting', roundFirstSeen: 2, text: 'y' }],
  });
  assert.deepEqual(noHistory, ['F1-3 survived 1 fix attempt(s): y']);
});

test('an introduced_by_fix finding names the round that introduced it', () => {
  assert.deepEqual(
    lookOutPoints({ findings: [{ id: 'F2-1', severity: 'blocking', status: 'introduced_by_fix', round: 2, text: 'regression here' }] }),
    ['the round-2 fix introduced F2-1: regression here'],
  );
});

test('a fixed finding gives "already fixed — keep it fixed"', () => {
  assert.deepEqual(
    lookOutPoints({ findings: [{ id: 'F3-1', severity: 'nit', status: 'fixed', round: 1, text: 'naming' }] }),
    ['already fixed — keep it fixed: F3-1 naming'],
  );
});

test('commits (oldest first, last MAX_COMMITS=20) and landing reds are listed', () => {
  assert.deepEqual(
    lookOutPoints({ commitSubjects: ['first try', 'second try'] }),
    ['attempts so far (commits, oldest first): first try; second try'],
  );
  const many = lookOutPoints({ commitSubjects: Array.from({ length: 25 }, (_, i) => `c${i}`) });
  assert.equal(many.length, 1);
  assert.equal(many[0], `attempts so far (commits, oldest first): ${Array.from({ length: 20 }, (_, i) => `c${i + 5}`).join('; ')}`);
  assert.deepEqual(
    lookOutPoints({ landingReds: ['job-1', 'job-2'] }),
    ['landing reds on this lane: job-1, job-2'],
  );
});

test('rules are emitted in the expected order', () => {
  const lines = lookOutPoints({
    findings: [
      { id: 'FIXED', status: 'fixed', text: 'done' },
      { id: 'INTRO', status: 'introduced_by_fix', round: 3, text: 'new bug' },
      { id: 'SURV', status: 'persisting', round: 1, text: 'old bug' },
    ],
    commitSubjects: ['c1'],
    landingReds: ['R1'],
  });
  assert.deepEqual(lines, [
    'SURV survived 1 fix attempt(s): old bug',
    'the round-3 fix introduced INTRO: new bug',
    'already fixed — keep it fixed: FIXED done',
    'attempts so far (commits, oldest first): c1',
    'landing reds on this lane: R1',
  ]);
});

// ------------------------------------------------------------------------------------------
// The byte cap: look-out lines drop first, then nits; blocking findings and the task tier
// are never dropped; `truncated` is set; a blocking-only over-cap input still renders every blocking id.

test('over the cap, look-out lines are dropped before nits', () => {
  const bigText = 'x'.repeat(400);
  const fixedFindings = Array.from({ length: 80 }, (_, i) => ({ id: `FX-${i}`, severity: 'nit', status: 'fixed', round: 1, text: bigText }));
  const out = buildFreshBrief(inputOf({
    findings: [
      { id: 'B1', severity: 'blocking', status: 'new', round: 1, file: 'lib/checkout.js', line: 1, text: 'blocking' },
      { id: 'N1', severity: 'nit', status: 'new', round: 1, file: 'lib/checkout.js', line: 2, text: 'nit-one' },
      { id: 'N2', severity: 'nit', status: 'new', round: 1, file: 'lib/checkout.js', line: 3, text: 'nit-two' },
      ...fixedFindings,
    ],
  }));
  assert.equal(out.truncated, true);
  assert.ok(out.lookOut.length < 80, 'some look-out lines were dropped');
  assert.ok(out.text.includes('N1') && out.text.includes('N2'), 'nits survive while look-out lines remain');
  assert.ok(out.text.includes('B1'), 'the blocking finding is kept');
  assert.ok(out.bytes <= FRESH_BRIEF_MAX_BYTES, 'the drop order brought the brief back under the cap');
  assert.equal(out.openFindings, 3);
});

test('with look-out exhausted, nits are dropped and blocking findings kept', () => {
  const out = buildFreshBrief(inputOf({
    contextMd: 'A'.repeat(20000),
    findings: [
      { id: 'B1', severity: 'blocking', status: 'new', round: 1, file: 'lib/checkout.js', line: 1, text: 'must fix' },
      { id: 'N1', severity: 'nit', status: 'new', round: 1, file: 'lib/checkout.js', line: 2, text: 'nit-one' },
      { id: 'N2', severity: 'nit', status: 'new', round: 1, file: 'lib/checkout.js', line: 3, text: 'nit-two' },
    ],
  }));
  assert.equal(out.truncated, true);
  assert.deepEqual(out.lookOut, []);
  assert.equal(out.openFindings, 1);
  assert.ok(out.text.includes('B1'), 'the blocking finding survives');
  assert.ok(!out.text.includes('nit-one') && !out.text.includes('nit-two'), 'nits are dropped');
  assert.ok(out.text.includes('## Task and done criteria'), 'the task tier is never dropped');
  assert.ok(out.bytes > FRESH_BRIEF_MAX_BYTES, 'blocking-only content still renders over the cap');
});

test('a blocking-only over-cap input renders every blocking id (text capped at 400)', () => {
  const out = buildFreshBrief(inputOf({
    contextMd: 'A'.repeat(20000),
    findings: Array.from({ length: 3 }, (_, i) => ({
      id: `B${i}`, severity: 'blocking', status: 'new', round: 1, file: 'lib/checkout.js', line: i + 1, text: 'z'.repeat(900),
    })),
  }));
  assert.equal(out.truncated, true);
  assert.equal(out.openFindings, 3);
  for (const id of ['B0', 'B1', 'B2']) assert.ok(out.text.includes(`- ${id} `), `renders ${id}`);
  assert.ok(out.text.includes(`${'z'.repeat(400)}…`), 'text is truncated at 400 with an ellipsis');
  assert.ok(!out.text.includes(`${'z'.repeat(401)}`));
});

// ------------------------------------------------------------------------------------------
// The `## Files owned` section is exactly what the repo's own parser reads.

test('the owned-files parser reads back exactly the owned paths', () => {
  const owned = ['lib/checkout.js', 'tests/checkout.test.js', 'lib/handoff/fresh-brief.js'];
  const out = buildFreshBrief(inputOf({ ownedPaths: owned }));
  const parsed = ownedPaths(out.text, REPO_ROOT);
  assert.deepEqual(parsed, [...owned].sort());
});

// ------------------------------------------------------------------------------------------
// No model-id literal outside comments; pure (no fs/child_process/db).

test('the module source names no model id outside comments', () => {
  const code = SOURCE
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');
  assert.doesNotMatch(code, /opus|sonnet|haiku|deepseek|gpt-|claude-|gemini/i);
});

test('the module is pure — no fs, child_process or database dependency', () => {
  assert.doesNotMatch(SOURCE, /require\(\s*['"](?:node:)?(fs|fs\/promises|child_process|better-sqlite3)['"]\s*\)/);
  assert.doesNotMatch(SOURCE, /process\.env/);
  assert.doesNotMatch(SOURCE, /\bnew\s+Database\b/);
});


// ── the four
//    contract lines (JOB_RULES) + the ledger request (REPORT_TEXT), and the flag-off byte-identity ──

const { WORK_LEDGER_D7_LINES, WORK_LEDGER_D7_LINE_E, WORK_LEDGER_D7_LINE_F, WORK_LEDGER_REQUEST_LINE, WORK_LEDGER_EXAMPLE } = require("@memda/shared/work-ledger");

/** Run `fn` with CTM_WORK_LEDGER forced, restoring the previous value. */
function withWorkLedger(value, fn) {
  const saved = process.env.CTM_WORK_LEDGER;
  if (value === undefined) delete process.env.CTM_WORK_LEDGER;
  else process.env.CTM_WORK_LEDGER = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_WORK_LEDGER;
    else process.env.CTM_WORK_LEDGER = saved;
  }
}

/** Assert each line of `lines` appears in `text` after the previous, so order is pinned too. */
function assertOrdered(text, lines, label) {
  let at = -1;
  for (const line of lines) {
    const found = text.indexOf(line, at + 1);
    assert.ok(found > at, `${label}: "${line.slice(0, 48)}…" appears after the previous line`);
    at = found;
  }
}

// Copied from buildFreshBrief's own output shape (git show HEAD:…/fresh-brief.js)
// for the getDefaultInput()/inputOf() fixture below.
const BASE_FRESH_BRIEF = "# Fresh takeover — checkout-retry\n\n## Your job\nYou are taking over a lane's fix with a fresh context. A cheaper model wrote the change on this branch; the final reviewer requested changes twice. Fix the code yourself so the change is correct and meets the done criteria.\n\n- read the task, the diff and the findings\n- check each finding against the code\n- fix every blocking finding that is real\n- fix a nit when it is cheap and clearly right\n- if you judge a finding wrong, leave the code and say why\n- make every done criterion hold\n- add or update regression tests where a finding or a criterion calls for one\n- regenerate checked-in generated output with the repo's own command, never by hand\n- run the focused tests (`node --test <file>`) for every test file you or the draft touched and every lint the done criteria name\n- leave your changes uncommitted (the lead commits)\n- stay inside the files you own\n- never start services, never use ports 3456 or 3457, never write to a database outside a test's temp dir\n\n## Report\neach finding with FIXED / NOT FIXED and why; each done criterion with how it is met; files changed; every test/lint command with its result.\n\n## Task and done criteria\n### Lane scope\nFix the flaky checkout retry.\n\n### Done criteria\n- retry is deterministic\n- focused tests pass\n\n## Files owned\n- `lib/checkout.js`\n- `tests/checkout.test.js`\n\n## Current state\nBranch impl/checkout-retry, merge-base aaa111, head bbb222. HEAD of this worktree is that head. The full diff under review is at .ctm-checkpoint/final-bbb222.diff. Trigger: T4.\n\n## Open review findings\n(none)\n";

test("the brief carries the four job-rule lines and the ledger request in the report", () => {
  const out = buildFreshBrief(inputOf());
  const job = out.text.slice(out.text.indexOf("## Your job"), out.text.indexOf("## Report"));
  assertOrdered(job, WORK_LEDGER_D7_LINES, "JOB_RULES");
  assert.ok(out.text.includes(WORK_LEDGER_REQUEST_LINE), "the report asks for the ledger block");
  assert.ok(out.text.includes(WORK_LEDGER_EXAMPLE), "the report carries the minimal example verbatim");
});

/** Run `fn` with CTM_TESTED_NEEDS_RECEIPT forced, restoring the previous value (hygiene: never leave env set). */
function withTestedNeedsReceipt(value, fn) {
  const saved = process.env.CTM_TESTED_NEEDS_RECEIPT;
  if (value === undefined) delete process.env.CTM_TESTED_NEEDS_RECEIPT;
  else process.env.CTM_TESTED_NEEDS_RECEIPT = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_TESTED_NEEDS_RECEIPT;
    else process.env.CTM_TESTED_NEEDS_RECEIPT = saved;
  }
}

// ── line (e) in JOB_RULES ──

test("CTM_TESTED_NEEDS_RECEIPT on appends line (e) right after the four job-rule lines in JOB_RULES", () => {
  const out = buildFreshBrief(inputOf());
  const job = out.text.slice(out.text.indexOf("## Your job"), out.text.indexOf("## Report"));
  assert.equal((job.match(new RegExp(WORK_LEDGER_D7_LINE_E.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) || []).length, 1, "line (e) appears exactly once");
  // JOB_RULES renders each rule as a `- ` bullet joined by newlines, so line (e) is the bullet right after line (d).
  const d = WORK_LEDGER_D7_LINES[WORK_LEDGER_D7_LINES.length - 1];
  assert.ok(job.includes(`\n- ${WORK_LEDGER_D7_LINE_E}`), "line (e) is a bullet");
  assert.equal(job.indexOf(`- ${WORK_LEDGER_D7_LINE_E}`), job.indexOf(`- ${d}`) + `- ${d}`.length + 1, "line (e) sits right after line (d)");
});

test("CTM_TESTED_NEEDS_RECEIPT off drops line (e) but keeps the four job-rule lines", () => {
  const job = withTestedNeedsReceipt("0", () => {
    const out = buildFreshBrief(inputOf());
    return out.text.slice(out.text.indexOf("## Your job"), out.text.indexOf("## Report"));
  });
  assert.equal(job.includes(WORK_LEDGER_D7_LINE_E), false, "no line (e) with the flag off");
  assertOrdered(job, WORK_LEDGER_D7_LINES, "JOB_RULES (flag off)");
});

test("flag off renders the fresh brief byte-for-byte as the base commit", () => {
  // EVERY switch off — the pre-change bytes. CTM_NOTE_TEST_PRECEDENCE (below) is independent
  // of CTM_WORK_LEDGER, so the base pin disables both.
  const out = withBothFlagsOff(() => buildFreshBrief(inputOf()));
  assert.equal(out.text, BASE_FRESH_BRIEF);
  assert.equal(out.text.includes("work-ledger"), false);
});

// ── the two fixer sentences
//    join JOB_RULES after the blocking rule; off, neither appears ──

const { NOTE_TEST_PRECEDENCE_LINES } = require('../lib/lane-review/constants');

/** Run `fn` with CTM_NOTE_TEST_PRECEDENCE forced, restoring the previous value. */
function withNoteTest(value, fn) {
  const saved = process.env.CTM_NOTE_TEST_PRECEDENCE;
  if (value === undefined) delete process.env.CTM_NOTE_TEST_PRECEDENCE;
  else process.env.CTM_NOTE_TEST_PRECEDENCE = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_NOTE_TEST_PRECEDENCE;
    else process.env.CTM_NOTE_TEST_PRECEDENCE = saved;
  }
}

/** Run `fn` with BOTH switches off (the pre-change bytes). */
function withBothFlagsOff(fn) {
  return withWorkLedger('0', () => withNoteTest('0', fn));
}

test('the fresh brief job rules gain the two fixer sentences right after the blocking rule (flag on)', () => {
  const out = buildFreshBrief(inputOf());
  const job = out.text.slice(out.text.indexOf('## Your job'), out.text.indexOf('## Report'));
  assertOrdered(job, [
    'fix every blocking finding that is real',
    ...NOTE_TEST_PRECEDENCE_LINES,
    'fix a nit when it is cheap and clearly right',
  ], 'JOB_RULES');
  assert.ok(job.includes(`- ${NOTE_TEST_PRECEDENCE_LINES[0]}`), 'the precedence sentence is a job-rule bullet');
});

test('with CTM_NOTE_TEST_PRECEDENCE off the job rules carry neither sentence', () => {
  const out = withNoteTest('0', () => buildFreshBrief(inputOf()));
  const job = out.text.slice(out.text.indexOf('## Your job'), out.text.indexOf('## Report'));
  for (const line of NOTE_TEST_PRECEDENCE_LINES) {
    assert.equal(job.includes(line), false, 'no extra sentence with the flag off');
  }
  assert.ok(job.includes('fix every blocking finding that is real'), 'the base job rules are unchanged');
});

// ── line (f) in
//    JOB_RULES — right after line (e) (or right after line (d) when (e) is off), and ONLY when the
//    related_sites tool will be mounted (the related-sites flag AND the probe door) ──────────────────

/** Run `fn` with CTM_RELATED_SITES forced, restoring the previous value. */
function withRelatedSites(value, fn) {
  const saved = process.env.CTM_RELATED_SITES;
  if (value === undefined) delete process.env.CTM_RELATED_SITES;
  else process.env.CTM_RELATED_SITES = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_RELATED_SITES;
    else process.env.CTM_RELATED_SITES = saved;
  }
}

/** Run `fn` with CTM_PROBE_DOOR forced, restoring the previous value. */
function withProbeDoor(value, fn) {
  const saved = process.env.CTM_PROBE_DOOR;
  if (value === undefined) delete process.env.CTM_PROBE_DOOR;
  else process.env.CTM_PROBE_DOOR = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_PROBE_DOOR;
    else process.env.CTM_PROBE_DOOR = saved;
  }
}

/** The `## Your job` section text of a built brief (JOB_RULES render there). */
const jobOf = (out) => out.text.slice(out.text.indexOf('## Your job'), out.text.indexOf('## Report'));

test('line (f) joins JOB_RULES exactly once, right after line (e)', () => {
  const job = jobOf(buildFreshBrief(inputOf()));
  assert.equal((job.match(new RegExp(WORK_LEDGER_D7_LINE_F.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length, 1, 'line (f) appears exactly once');
  assert.ok(job.includes(`\n- ${WORK_LEDGER_D7_LINE_F}`), 'line (f) is a job-rule bullet');
  const e = `- ${WORK_LEDGER_D7_LINE_E}`;
  assert.equal(job.indexOf(`- ${WORK_LEDGER_D7_LINE_F}`), job.indexOf(e) + e.length + 1, 'line (f) sits right after line (e)');
  assertOrdered(job, WORK_LEDGER_D7_LINES, 'JOB_RULES with line (f)');
});

test('CTM_RELATED_SITES off drops line (f) but keeps the four job-rule lines and line (e)', () => {
  const job = withRelatedSites('0', () => jobOf(buildFreshBrief(inputOf())));
  assert.equal(job.includes(WORK_LEDGER_D7_LINE_F), false, 'no line (f) with the related-sites flag off');
  assert.ok(job.includes(`- ${WORK_LEDGER_D7_LINE_E}`), 'line (e) survives the related-sites flag off');
  assertOrdered(job, WORK_LEDGER_D7_LINES, 'JOB_RULES (related-sites off)');
});

test('with the probe door off, JOB_RULES carries no line (f)', () => {
  const job = withProbeDoor('0', () => jobOf(buildFreshBrief(inputOf())));
  assert.equal(job.includes(WORK_LEDGER_D7_LINE_F), false, 'no line (f) when the probe door is off');
  assert.ok(job.includes(`- ${WORK_LEDGER_D7_LINE_E}`), 'line (e) is unaffected by the probe door');
});

test('with line (e) off, line (f) is the bullet right after line (d)', () => {
  const job = withTestedNeedsReceipt('0', () => jobOf(buildFreshBrief(inputOf())));
  assert.equal(job.includes(WORK_LEDGER_D7_LINE_E), false, 'line (e) is off');
  assert.equal((job.match(new RegExp(WORK_LEDGER_D7_LINE_F.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length, 1, 'line (f) appears exactly once');
  const d = WORK_LEDGER_D7_LINES[WORK_LEDGER_D7_LINES.length - 1];
  assert.equal(job.indexOf(`- ${WORK_LEDGER_D7_LINE_F}`), job.indexOf(`- ${d}`) + `- ${d}`.length + 1, 'line (f) sits right after line (d)');
});
