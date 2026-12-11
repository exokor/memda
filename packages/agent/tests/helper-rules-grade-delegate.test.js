'use strict';

// The grader applied to DELEGATE rows as CALIBRATION.
//
// Three halves, all hermetic — no socket, no port, no real model:
//
//   A. the delegate card and the reply contract (grade.js): the card carries the brief, the report
//      (head AND tail inside the card budget), the touched-path count, the observable label, its
//      facts and the tool lines; the reply is the delegate rubric's three fields.
//   B. the judge choice: a worker whose identity family matches the primary pin is graded
//      by `helper_rules.grader_model_alt`, or SKIPPED as `grade_skipped_same_family`.
//   C. Against a real in-memory brain (the v3 schema): flipping every stored grade changes
//      no cell state and no delegate stat — the grade is calibration data, never a router input.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { ensureHelperRulesSchemaV3, GRADER_MODEL_ALT_KEY, GRADER_MODEL_KEY } = require('../brain/helper-rules-schema');
const { delegateMetrics, evaluateCell } = require('../lib/helper-rules/evaluate');
const {
  evaluateAndApply,
  readCell,
  readDelegateStats,
  recordOutcome,
} = require('../lib/helper-rules/store');
const {
  CARD_MAX_CHARS,
  DEFAULT_GRADER_MODEL_KV,
  DELEGATE_MODEL_ALT_KV,
  GRADE_SKIPPED_SAME_FAMILY,
  _fitDelegateReport,
  delegateGradeToJson,
  gradeDelegate,
  graderForWorker,
  readGraderModelAlt,
  shouldGrade,
} = require('../lib/helper-rules/grade');
const { MAX_COMPLETION_TOKENS } = require('../llm/model-roles');

const DELEGATE_RUBRIC_PATH = path.join(__dirname, '..', 'lib', 'helper-rules', 'delegate-rubric.md');

/** The pinned primary judge the seeded schema ships (a literal only in the fixture, never in lib/). */
const PRIMARY_PIN = 'claude-opus-5-5';
const WORKER_ID = 'w-3-delegate';

/** A completeForRole spy: records every request, answers with `content` (or throws `error`). */
function spy({ content = '{"sufficient": true, "why": "the brief is done", "confidence": "high"}', error = null, stopReason = null } = {}) {
  const requests = [];
  return {
    requests,
    completeForRole: async (request) => {
      requests.push(request);
      if (error) throw error;
      return { content, model: request.model, stopReason };
    },
  };
}

function cardTextOf(model, index = 0) {
  return model.requests[index].messages[0].content;
}

const CARD = Object.freeze({
  brief: 'Deliverable: add the `--json` flag to bin/report.js and cover it with one test.',
  report: '## What I did\nAdded the flag.\n\n## Verification\nnpm test -- report',
  touched_paths_n: 3,
  label: 'reworked',
  facts: { terminal_status: 'completed', generation: 2, lead_edits_overlap_n: 1, landing: { job: 'j-1' } },
  toolLog: [{ tool: 'Read', path: '3' }, { tool: 'Grep', path: '1' }],
});

// --- A. the delegate card and the reply --------------------------------------------------

test('the delegate card carries the brief, the report, the path count, the label, its facts and the tools', async () => {
  const model = spy();
  const result = await gradeDelegate(CARD, { completeForRole: model.completeForRole, graderModel: PRIMARY_PIN, sessionId: WORKER_ID });
  assert.deepEqual(result, { ok: true, sufficient: true, why: 'the brief is done', confidence: 'high' });

  const text = cardTextOf(model);
  assert.ok(text.startsWith('## Brief\nDeliverable: add the `--json` flag'), 'the brief leads the card');
  assert.match(text, /## Report\n## What I did\nAdded the flag\./, 'the report body is on the card');
  assert.match(text, /npm test -- report/, 'the whole (short) report reaches the judge');
  assert.match(text, /touched_paths_n: 3/);
  assert.match(text, /label: reworked/, 'the observable label the grade is calibrated against is shown');
  assert.match(text, /terminal_status: completed/);
  assert.match(text, /generation: 2/);
  assert.match(text, /lead_edits_overlap_n: 1/);
  assert.match(text, /landing: \{"job":"j-1"\}/);
  assert.match(text, /## Tools used\nRead 3\nGrep 1\n?$/);
  assert.ok(text.length <= CARD_MAX_CHARS, 'the card is built inside CARD_MAX_CHARS');

  // The grader call is charged exactly like today's explore call — same task plumbing, the
  // role API ceiling, temperature 0, and the closing worker's id as `sessionId`.
  const request = model.requests[0];
  assert.equal(request.task, 'delegate-outcome-grade');
  assert.equal(request.model, PRIMARY_PIN);
  assert.equal(request.maxTokens, MAX_COMPLETION_TOKENS);
  assert.equal(request.temperature, 0);
  assert.equal(request.sessionId, WORKER_ID);
  assert.equal(request.system, fs.readFileSync(DELEGATE_RUBRIC_PATH, 'utf8'), 'system IS the delegate rubric file');
  assert.match(request.system, /Did the worker's report and diff complete the brief as specified/, 'the rubric asks the one question');
});

test('a report longer than its share keeps its head AND its tail around one elision marker', async () => {
  const model = spy();
  const report = `HEAD-MARKER-The flag was added to bin/report.js.\n${'x'.repeat(60000)}\nTAIL-MARKER-unresolved: the --json schema is not documented yet.`;
  await gradeDelegate({ ...CARD, report }, { completeForRole: model.completeForRole, graderModel: PRIMARY_PIN });
  const text = cardTextOf(model);
  assert.ok(text.length <= CARD_MAX_CHARS, 'the elided card is still within CARD_MAX_CHARS');
  assert.match(text, /HEAD-MARKER-The flag was added/, 'the head of the report survives');
  assert.match(text, /TAIL-MARKER-unresolved/, 'the TAIL of the report survives -- the explore-era bug was a head-only clip');
  assert.match(text, /…\[elided \d+ chars\]…/, 'the elision is announced on the card');

  // The fitting rule itself: two thirds head, one third tail, marker in between.
  const fitted = _fitDelegateReport(`${'A'.repeat(300)}${'Z'.repeat(3)}`, 68);
  assert.ok(fitted.startsWith('A'.repeat(24)), 'the head keeps two thirds of the 36-char text budget');
  assert.ok(fitted.endsWith('Z'.repeat(3)), 'the tail keeps the rest');
  assert.match(fitted, /…\[elided 267 chars\]…/);
  assert.ok(fitted.length <= 68);
  // At or under the budget the text is untouched, and an absent report is ''.
  assert.equal(_fitDelegateReport('short report', 200), 'short report');
  assert.equal(_fitDelegateReport(null, 200), '');
});

test('the delegate reply is sufficient/why/confidence — fenced parses, a missing sufficient is retried once', async () => {
  const fenced = spy({ content: '```json\n{"sufficient": false, "why": "the test is missing", "confidence": "medium"}\n```' });
  const parsed = await gradeDelegate(CARD, { completeForRole: fenced.completeForRole, graderModel: PRIMARY_PIN });
  assert.deepEqual(parsed, { ok: true, sufficient: false, why: 'the test is missing', confidence: 'medium' });
  assert.equal(fenced.requests.length, 1, 'a fenced reply needs no retry');

  // `coverage` is NOT a delegate field: an explore-shaped reply still parses here (it answers the
  // one question the card asked) and simply carries no `why`/`confidence`.
  const exploreShape = spy({ content: '{"sufficient": true, "coverage": "all"}' });
  assert.deepEqual(
    await gradeDelegate(CARD, { completeForRole: exploreShape.completeForRole, graderModel: PRIMARY_PIN }),
    { ok: true, sufficient: true, why: '', confidence: null },
  );
  assert.equal(exploreShape.requests.length, 1);

  // A reply with no `sufficient` at all is not a verdict: one re-ask, then a stored failure.
  const noVerdict = spy({ content: '{"why": "I think so", "confidence": "low"}' });
  const notAVerdict = await gradeDelegate(CARD, { completeForRole: noVerdict.completeForRole, graderModel: PRIMARY_PIN });
  assert.equal(notAVerdict.ok, false);
  assert.equal(notAVerdict.error, 'grade_unparsed');
  assert.equal(noVerdict.requests.length, 2, 'the one bounded retry ran');
  assert.match(noVerdict.requests[1].messages[2].content, /Parse error: missing sufficient/);

  // The parse guards hold for the delegate card too: a cut-off or empty reply is never parsed.
  const truncated = spy({ content: '{"sufficient": tr', stopReason: 'max_tokens' });
  assert.deepEqual(
    await gradeDelegate(CARD, { completeForRole: truncated.completeForRole, graderModel: PRIMARY_PIN }),
    { ok: false, error: 'grade_truncated', stop_reason: 'max_tokens', raw: '{"sufficient": tr' },
  );
  const empty = spy({ content: '' });
  assert.deepEqual(
    await gradeDelegate(CARD, { completeForRole: empty.completeForRole, graderModel: PRIMARY_PIN }),
    { ok: false, error: 'grade_empty', stop_reason: null },
  );

  // No pin, no grade with something else.
  const never = spy();
  assert.deepEqual(await gradeDelegate(CARD, { completeForRole: never.completeForRole, graderModel: '  ' }), { ok: false, error: 'grader_model_unset' });
  assert.equal(never.requests.length, 0);
});

test('the sampling counter is the same 1-in-EXPLORE_GRADE_EVERY used for explore rows', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 9, 10, 15, 20, 25].filter(shouldGrade), [5, 10, 15, 20, 25]);
});

// --- B. the judge choice ---------------------------------------------------------

test('a same-family worker is graded by the alt pin, or skipped when there is none', () => {
  const db = new Database(':memory:');
  try {
    db.exec("CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '')");
    db.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)').run(DEFAULT_GRADER_MODEL_KV, PRIMARY_PIN);

    // Same family, no alt pin -> SKIPPED (never graded by the worker's own family).
    assert.deepEqual(graderForWorker({ db, workerModel: `${PRIMARY_PIN}-variant` }), {
      model: null,
      skipped: GRADE_SKIPPED_SAME_FAMILY,
    });
    assert.equal(GRADE_SKIPPED_SAME_FAMILY, 'grade_skipped_same_family');

    // With an alt pin the alt judge answers instead.
    db.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)').run(DELEGATE_MODEL_ALT_KV, 'other-family-judge-2');
    assert.equal(DELEGATE_MODEL_ALT_KV, GRADER_MODEL_ALT_KEY, 'the kv key is the schema\'s own');
    assert.equal(readGraderModelAlt(db), 'other-family-judge-2');
    assert.deepEqual(graderForWorker({ db, workerModel: `${PRIMARY_PIN}-variant` }), { model: 'other-family-judge-2', skipped: null });

    // A different family keeps the primary pin.
    assert.deepEqual(graderForWorker({ db, workerModel: 'deepseek-v4p1-flash' }), { model: PRIMARY_PIN, skipped: null });
    // An unknown worker model cannot be compared, so it reads as "different family" (grade, don't skip).
    assert.deepEqual(graderForWorker({ db, workerModel: null }), { model: PRIMARY_PIN, skipped: null });
    // An unset primary pin is unset, never the alt's problem.
    db.prepare('DELETE FROM kv_store WHERE key = ?').run(DEFAULT_GRADER_MODEL_KV);
    assert.deepEqual(graderForWorker({ db, workerModel: 'deepseek-v4p1-flash' }), { model: null, skipped: null });
    assert.equal(readGraderModelAlt(db), 'other-family-judge-2');
    assert.equal(GRADER_MODEL_KEY, DEFAULT_GRADER_MODEL_KV);
  } finally {
    db.close();
  }

  // Same kv read contract as the primary pin: a bare handle (or none) reads as unset.
  const bare = new Database(':memory:');
  try {
    assert.equal(readGraderModelAlt(bare), '');
  } finally {
    bare.close();
  }
  assert.equal(readGraderModelAlt(null), '');
});

test('the family comparison is the caller-injected identity grammar, not a copy of it', () => {
  const db = new Database(':memory:');
  try {
    db.exec("CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '')");
    db.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)').run(DEFAULT_GRADER_MODEL_KV, PRIMARY_PIN);
    const seen = [];
    // Any pure family reader works; the hook injects llm/model-id-grammar's `parseModelId(...).identity.family`.
    const identityFamilyOf = (modelId) => {
      seen.push(modelId);
      const id = String(modelId || '').toLowerCase();
      return id.includes('judge') || id === PRIMARY_PIN ? 'judge-family' : 'worker-family';
    };
    assert.deepEqual(graderForWorker({ db, workerModel: 'judge-1', identityFamilyOf }), {
      model: null,
      skipped: GRADE_SKIPPED_SAME_FAMILY,
    });
    assert.deepEqual(graderForWorker({ db, workerModel: 'worker-1', identityFamilyOf }), { model: PRIMARY_PIN, skipped: null });
    assert.deepEqual(seen, ['judge-1', PRIMARY_PIN, 'worker-1', PRIMARY_PIN], 'the injected reader sees the worker and the pin');
  } finally {
    db.close();
  }
});

test('delegateGradeToJson records the label, the agreement and the judge for every label', () => {
  const grade = (sufficient) => ({ ok: true, sufficient, why: 'because', confidence: 'high' });
  const json = (result, meta) => delegateGradeToJson(result, { graderModel: PRIMARY_PIN, skipped: null, ...meta });
  // Agrees = (sufficient === label is accepted); a landed row counts as accepted.
  assert.equal(json(grade(true), { label: 'accepted' }).agrees, true);
  assert.equal(json(grade(false), { label: 'accepted' }).agrees, false);
  assert.equal(json(grade(false), { label: 'reworked' }).agrees, true);
  assert.equal(json(grade(true), { label: 'reworked' }).agrees, false);
  assert.equal(json(grade(false), { label: 'redone' }).agrees, true);
  assert.equal(json(grade(false), { label: 'failed' }).agrees, true);
  assert.equal(json(grade(true), { label: 'failed' }).agrees, false);
  assert.equal(json(grade(false), { label: 'unmeasured' }).agrees, true);
  // `landed === 1` is the observable "it shipped", whatever the late label says.
  assert.equal(json(grade(true), { label: 'reworked', landed: 1 }).agrees, true);
  assert.equal(json(grade(false), { label: 'reworked', landed: 1 }).agrees, false);
  assert.equal(json(grade(false), { label: 'reworked', landed: 0 }).agrees, true);

  assert.deepEqual(json(grade(true), { label: 'accepted', landed: 0 }), {
    sufficient: true,
    why: 'because',
    confidence: 'high',
    kind: 'delegate',
    label_at_grade: 'accepted',
    grader_model: PRIMARY_PIN,
    skipped: null,
    agrees: true,
  });

  // An unavailable sample (and a SKIP) agree with nothing: `agrees: null` keeps it out of the rate.
  const unavailable = json({ ok: false, error: 'grade_unparsed', stop_reason: 'end_turn', raw: 'nope' }, { label: 'failed' });
  assert.equal(unavailable.unavailable, true);
  assert.equal(unavailable.error, 'grade_unparsed');
  assert.equal(unavailable.agrees, null);
  assert.equal(unavailable.kind, 'delegate');
  assert.equal(unavailable.label_at_grade, 'failed');
  assert.equal(unavailable.raw, 'nope');
  const skipped = delegateGradeToJson({ ok: false, error: GRADE_SKIPPED_SAME_FAMILY }, { label: 'accepted', graderModel: null, skipped: GRADE_SKIPPED_SAME_FAMILY });
  assert.equal(skipped.skipped, GRADE_SKIPPED_SAME_FAMILY);
  assert.equal(skipped.agrees, null);
  assert.equal(skipped.grader_model, null);
});

// --- C. the grade is calibration, never a state or a stat --------------------------

let db;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec("CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT (datetime('now')))");
  ensureHelperRulesSchemaV3(db);
});

afterEach(() => {
  try { db.close(); } catch { /* expected: a setup failure may leave the handle already closed */ }
});

const CELL_KEY = 'delegate|debug|route-a:model-a';

function delegateRow({ id, decision, label = decision, generation = 1, usd = 0.01 }) {
  recordOutcome(db, {
    id,
    cell_key: CELL_KEY,
    kind: 'delegate',
    decision,
    label,
    worker_id: id,
    route: 'route-a',
    model: 'model-a',
    agent: 'claude',
    worker_profile: 'implementation',
    task_class: 'debug',
    task_size: null,
    task_risk: null,
    helper_usd: usd,
    facts_json: { generation, opened_at: 1770000000000, terminal_at: 1770000100000 },
  });
}

/** Write one grade exactly as the hook does, then let the store re-evaluate. */
function writeGrade(id, sufficient, label) {
  db.prepare('UPDATE helper_outcomes SET grade_json = ? WHERE id = ?').run(
    JSON.stringify(delegateGradeToJson(
      { ok: true, sufficient, why: 'calibration', confidence: 'high' },
      { label, landed: 0, graderModel: PRIMARY_PIN, skipped: null },
    )),
    id,
  );
  return evaluateAndApply(db, CELL_KEY);
}

test('flipping every stored grade changes no cell state and no delegate stat', () => {
  const labels = ['accepted', 'reworked', 'accepted', 'redone', 'failed', 'accepted'];
  labels.forEach((decision, i) => delegateRow({ id: `g${i + 1}`, decision }));

  // Every grade says "sufficient" first, so three rows (reworked/redone/failed) DISAGREE.
  let applied;
  for (let i = 1; i <= labels.length; i += 1) applied = writeGrade(`g${i}`, true, labels[i - 1]);

  assert.equal(applied.state, 'on', 'no grade moves the cell state');
  assert.equal(applied.changed, false);
  const statsBefore = JSON.stringify(readDelegateStats(db, {}));
  const eventsBefore = db.prepare('SELECT COUNT(*) AS n FROM helper_rule_events').get().n;
  const metricsBefore = JSON.parse(readCell(db, CELL_KEY).metrics_json);
  assert.equal(metricsBefore.graded, 6, 'all six rows carry a verdict');
  assert.equal(metricsBefore.agreement, 3 / 6);

  // Flip EVERY grade to the opposite verdict, exactly as the calibration check requires.
  for (let i = 1; i <= labels.length; i += 1) applied = writeGrade(`g${i}`, false, labels[i - 1]);

  assert.equal(applied.state, 'on', 'the flipped grades move no state either');
  assert.equal(applied.changed, false);
  assert.equal(readCell(db, CELL_KEY).state, 'on');
  assert.equal(JSON.stringify(readDelegateStats(db, {})), statsBefore, 'the stats output is byte-identical');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM helper_rule_events').get().n, eventsBefore, 'no state event is written');
  // The flip really happened: g2 is `reworked`, so its verdict disagreed before and agrees now.
  assert.equal(JSON.parse(db.prepare('SELECT grade_json FROM helper_outcomes WHERE id = ?').get('g2').grade_json).agrees, true);
  assert.equal(JSON.parse(db.prepare('SELECT grade_json FROM helper_outcomes WHERE id = ?').get('g1').grade_json).agrees, false);
  // Only the calibration moved (the rate is unchanged here because every verdict flipped), and the
  // counts a state transition would have to read did not move on either write.
  const metricsAfter = JSON.parse(readCell(db, CELL_KEY).metrics_json);
  assert.equal(metricsAfter.n, metricsBefore.n);
  assert.equal(metricsAfter.accepted, metricsBefore.accepted);
  assert.equal(metricsAfter.failed, metricsBefore.failed);
  assert.equal(metricsAfter.graded, 6);
});

test('the cell metrics report graded/agreement (null when nothing was graded) and the same-family skips', () => {
  const rows = Array.from({ length: 4 }, (_, i) => ({
    decision: 'accepted', label: 'accepted', landed: 0, helper_usd: 0.01, facts_json: '{}', seq: i + 1,
  }));
  // Ungraded: the rate is null, not 0 — an empty sample is not a bad judge.
  assert.deepEqual(delegateMetrics(rows), {
    n: 4, accepted: 4, reworked: 0, redone: 0, failed: 0, usd_p50: 0.01, graded: 0, agreement: null, skipped_same_family: 0,
  });

  // Two verdicts that agree, one that does not, one skip, one unavailable sample.
  rows[0].grade_json = JSON.stringify({ sufficient: true, agrees: true, kind: 'delegate' });
  rows[1].grade_json = JSON.stringify({ sufficient: true, agrees: true, kind: 'delegate' });
  rows[2].grade_json = JSON.stringify({ sufficient: false, agrees: false, kind: 'delegate' });
  rows[3].grade_json = JSON.stringify({ unavailable: true, error: 'grade_skipped_same_family', skipped: 'grade_skipped_same_family' });
  const metrics = delegateMetrics(rows);
  assert.equal(metrics.graded, 3, 'a skipped sample is not a grade');
  assert.equal(metrics.agreement, 2 / 3);
  assert.equal(metrics.skipped_same_family, 1);

  // A row graded before the change (verdict only, no `agrees` bit) is re-derived with the same rule.
  rows[3].grade_json = JSON.stringify({ sufficient: false });
  const derived = delegateMetrics(rows);
  assert.equal(derived.graded, 4);
  assert.equal(derived.agreement, 2 / 4);
  assert.equal(derived.skipped_same_family, 0);

  // The calibration is NOT a threshold: the same 4-row window through `evaluateCell` moves nothing.
  const verdict = evaluateCell({ cell_key: CELL_KEY, kind: 'delegate', state: 'on' }, rows);
  assert.equal(verdict.state, 'on');
  assert.equal(verdict.reason, null);
});
