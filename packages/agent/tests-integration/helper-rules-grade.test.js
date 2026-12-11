'use strict';

// lib/helper-rules/grade.js — the 1-in-5 spot-check
// grader for exploration hand-offs. Pure unit test: `completeForRole` is a local spy, so nothing
// here opens a socket, a port or a real model. The two temp-db cases at the end exercise the
// store-side contract (helperRulesSetGrade / closeOutcome.seq) on the repo's migrated template.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  CARD_MAX_CHARS,
  DEFAULT_GRADER_MODEL_KV,
  EXPLORE_GRADE_EVERY,
  GRADE_TASK,
  GRADE_TIMEOUT_MS,
  RAW_MAX_CHARS,
  REPORT_MAX_CHARS,
  TOOLS_NONE_LINE,
  TOOLS_UNAVAILABLE_LINE,
  gradeHandoff,
  gradeToJson,
  readGraderModel,
  shouldGrade,
} = require('../lib/helper-rules/grade');
const gradeModule = require('../lib/helper-rules/grade');
// The budget is the role API's ceiling, so the test imports the value rather than
// pinning a copy of it.
const { MAX_COMPLETION_TOKENS } = require('../llm/model-roles');

const GRADE_PATH = path.join(__dirname, '..', 'lib', 'helper-rules', 'grade.js');

const RUBRIC_PATH = path.join(__dirname, '..', 'lib', 'helper-rules', 'explore-rubric.md');
const CARD = Object.freeze({
  brief: 'Q: where is the explore flag read?\nKnown so far: mcp-protocol-contract.js\nStop when: the flag is read and the branch named',
  report: '| packages/agent/lib/a.js:12 | the flag is read here |\n| packages/agent/lib/b.js:34 | the branch |',
  toolLog: [{ tool: 'Read', path: '3' }, { tool: 'Grep', path: '1' }],
});
// Every result built from CARD carries the card's report facts; CARD's report is
// far under REPORT_MAX_CHARS, so it is shown whole and nothing is elided.
const CARD_FACTS = Object.freeze({ report_chars: CARD.report.length, report_chars_shown: CARD.report.length, report_elided: false });

/**
 * A completeForRole spy: records every request, answers with `content` (or throws `error`).
 * `contents` answers per call; the last entry repeats. `stopReason` /
 * `stopReasons` mirror the provider's stop reason the role API returns.
 */
function spy({
  content = '{"sufficient": true, "coverage": "all", "inaccuracies": 0, "why": "complete"}',
  contents = null, error = null, stopReason = null, stopReasons = null,
} = {}) {
  const requests = [];
  return {
    requests,
    completeForRole: async (request) => {
      requests.push(request);
      if (error) throw error;
      const index = Math.min(requests.length - 1, contents ? contents.length - 1 : 0);
      return {
        content: contents ? contents[index] : content,
        model: request.model,
        stopReason: stopReasons ? stopReasons[index] : stopReason,
      };
    },
  };
}

test('an empty grader model is grader_model_unset, and completeForRole is never called', async () => {
  const model = spy();
  const result = await gradeHandoff(CARD, { completeForRole: model.completeForRole, graderModel: '' });
  assert.deepEqual(result, { ok: false, error: 'grader_model_unset' });
  assert.equal(model.requests.length, 0);

  // Whitespace is not a pin either.
  const blank = await gradeHandoff(CARD, { completeForRole: model.completeForRole, graderModel: '   ' });
  assert.deepEqual(blank, { ok: false, error: 'grader_model_unset' });
  assert.equal(model.requests.length, 0);
});

test('a throwing completeForRole returns its code, never a rejected promise', async () => {
  const coded = spy({ error: Object.assign(new Error('pin unavailable'), { code: 'model_not_found' }) });
  const result = await gradeHandoff(CARD, { completeForRole: coded.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.deepEqual(result, { ok: false, error: 'model_not_found', ...CARD_FACTS });

  // No code -> the message is the error.
  const bare = spy({ error: new Error('socket hang up') });
  assert.deepEqual(
    await gradeHandoff(CARD, { completeForRole: bare.completeForRole, graderModel: 'grader-pin-under-test' }),
    { ok: false, error: 'socket hang up', ...CARD_FACTS },
  );
});

test('gradeToJson of a failed grade is {unavailable:true, error} — the sample is excluded', () => {
  assert.deepEqual(gradeToJson({ ok: false, error: 'grader_model_unset' }), { unavailable: true, error: 'grader_model_unset' });
  assert.deepEqual(gradeToJson({ ok: false, error: 'grade_unparsed' }), { unavailable: true, error: 'grade_unparsed' });
  assert.deepEqual(gradeToJson(null), { unavailable: true, error: 'grade_failed' });
  assert.deepEqual(gradeToJson({ ok: true, sufficient: false, coverage: 'little', inaccuracies: 2, why: 'missing the flag' }), {
    sufficient: false, coverage: 'little', inaccuracies: 2, why: 'missing the flag',
  });
});

test('a well-formed reply parses all four fields', async () => {
  const model = spy({
    content: '{"sufficient": false, "coverage": "most", "inaccuracies": 3, "why": "line 88 is stale"}',
  });
  const result = await gradeHandoff(CARD, { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.deepEqual(result, { ok: true, sufficient: false, coverage: 'most', inaccuracies: 3, why: 'line 88 is stale', ...CARD_FACTS });
});

test('prose (and a fenced block) around the JSON still parses', async () => {
  const model = spy({
    content: 'Here is my verdict:\n```json\n{"sufficient": true, "coverage": "all", "inaccuracies": 0, "why": "nothing missing"}\n```\nHope that helps.',
  });
  const result = await gradeHandoff(CARD, { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.deepEqual(result, { ok: true, sufficient: true, coverage: 'all', inaccuracies: 0, why: 'nothing missing', ...CARD_FACTS });
});

// --- Fence strip, one retry, failures visible -------------------------

test('a reply that is one ```json fence parses on the first call', async () => {
  const model = spy({
    content: '```json\n{"sufficient": true, "coverage": "most", "inaccuracies": 1, "why": "fenced"}\n```',
  });
  const result = await gradeHandoff(CARD, { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.deepEqual(result, { ok: true, sufficient: true, coverage: 'most', inaccuracies: 1, why: 'fenced', ...CARD_FACTS });
  assert.equal(model.requests.length, 1, 'a fenced reply needs no retry');

  // A bare fence (no language word) and trailing whitespace are stripped too.
  const bare = spy({ content: '\n```\n{"sufficient": false, "coverage": "little"}\n```\n\n' });
  const parsed = await gradeHandoff(CARD, { completeForRole: bare.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.sufficient, false);
  assert.equal(parsed.coverage, 'little');
  assert.equal(bare.requests.length, 1);

  // A one-line ```json {...}``` is not a fence LINE — the field regexes still find the verdict.
  const inline = spy({ content: '```json {"sufficient": true, "coverage": "all"}```' });
  const inlineResult = await gradeHandoff(CARD, { completeForRole: inline.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.equal(inlineResult.ok, true);
  assert.equal(inlineResult.coverage, 'all');
  assert.equal(inline.requests.length, 1);
});

test('prose then a valid reply grades on the one retry, which carries the raw reply and the parse error', async () => {
  const prose = 'I could not find the flag, so I stopped.';
  const model = spy({ contents: [prose, '{"sufficient": true, "coverage": "all", "inaccuracies": 0, "why": "retried"}'] });
  const result = await gradeHandoff(CARD, { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.deepEqual(result, { ok: true, sufficient: true, coverage: 'all', inaccuracies: 0, why: 'retried', ...CARD_FACTS });
  assert.equal(model.requests.length, 2, 'exactly one retry');

  // Same pin, same rubric, same caps on both calls.
  assert.equal(model.requests[1].model, 'grader-pin-under-test');
  assert.equal(model.requests[1].system, model.requests[0].system);
  assert.equal(model.requests[1].maxTokens, MAX_COMPLETION_TOKENS);
  assert.equal(model.requests[1].timeoutMs, GRADE_TIMEOUT_MS);
  assert.equal(model.requests[1].temperature, 0);

  const retry = model.requests[1].messages;
  assert.equal(retry.length, 3);
  assert.deepEqual(retry[0], model.requests[0].messages[0], 'the original card is re-sent');
  assert.equal(retry[1].role, 'assistant');
  assert.equal(retry[1].content, prose, 'the assistant turn is the first raw reply');
  assert.equal(retry[2].role, 'user');
  assert.match(retry[2].content, /Parse error: missing/);
});

test('two prose replies is grade_unparsed with a bounded raw reply, and gradeToJson keeps it', async () => {
  const first = `${'a'.repeat(5000)}`;
  const second = `${'b'.repeat(5000)}`;
  const model = spy({ contents: [first, second] });
  const result = await gradeHandoff(CARD, { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'grade_unparsed');
  assert.equal(model.requests.length, 2, 'the retry still ran');
  assert.equal(result.raw.length, RAW_MAX_CHARS);
  assert.equal(result.raw, second.slice(0, RAW_MAX_CHARS), 'raw is the second reply, clipped');

  const json = gradeToJson(result);
  assert.deepEqual(json, { unavailable: true, error: 'grade_unparsed', raw: second.slice(0, RAW_MAX_CHARS), ...CARD_FACTS });
  assert.ok(json.raw.length <= 2048);
});

test('the card report comes from report_path, else last_message_path, else reads empty', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-grade-report-'));
  try {
    const lastMessage = path.join(dir, 'last-message.txt');
    fs.writeFileSync(lastMessage, 'src/a.js:1 found\n');
    const model = spy();
    // report_path is set but missing -> the fallback is last_message_path.
    await gradeHandoff(
      { brief_path: '', report_path: path.join(dir, 'purged-report.md'), last_message_path: lastMessage, toolLog: [] },
      { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' },
    );
    const text = model.requests[0].messages[0].content;
    assert.match(text, /## Report\nsrc\/a\.js:1 found/);
    assert.equal(model.requests[0].messages[0].role, 'user');

    // A real report_path wins over last_message_path.
    const report = path.join(dir, 'report.md');
    fs.writeFileSync(report, 'REPORT-BODY src/b.js:2\n');
    await gradeHandoff(
      { brief_path: '', report_path: report, last_message_path: lastMessage, toolLog: [] },
      { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' },
    );
    assert.match(model.requests[1].messages[0].content, /## Report\nREPORT-BODY src\/b\.js:2/);

    // Neither path exists: the report section is empty and nothing throws.
    await gradeHandoff(
      { brief_path: path.join(dir, 'gone-brief.md'), report_path: path.join(dir, 'gone-report.md'), last_message_path: null, toolLog: [] },
      { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' },
    );
    const empty = model.requests[2].messages[0].content;
    const reportSection = empty.split('## Report')[1].split('## Tools used')[0];
    assert.equal(reportSection.trim(), '', 'the report section is empty');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a reply missing coverage (or sufficient) is grade_unparsed', async () => {
  // A failure that survives the one retry now also carries the raw reply, so the stored
  // sample shows why it failed. The error code and the retry count are what this case pins.
  const noCoverage = spy({ content: '{"sufficient": true, "inaccuracies": 0, "why": "x"}' });
  const missingCoverage = await gradeHandoff(CARD, { completeForRole: noCoverage.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.equal(missingCoverage.ok, false);
  assert.equal(missingCoverage.error, 'grade_unparsed');
  assert.equal(typeof missingCoverage.raw, 'string');
  assert.equal(noCoverage.requests.length, 2, 'the one retry ran');

  const noSufficient = spy({ content: '{"coverage": "all", "inaccuracies": 0, "why": "x"}' });
  const missingSufficient = await gradeHandoff(CARD, { completeForRole: noSufficient.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.equal(missingSufficient.ok, false);
  assert.equal(missingSufficient.error, 'grade_unparsed');
  assert.match(noSufficient.requests[1].messages[2].content, /Parse error: missing sufficient/);

  // An out-of-vocabulary coverage value is not a verdict either.
  const badCoverage = spy({ content: '{"sufficient": true, "coverage": "some", "inaccuracies": 0}' });
  const bad = await gradeHandoff(CARD, { completeForRole: badCoverage.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'grade_unparsed');
});

test('the card carries the brief, the report and the tool lines, clipped to CARD_MAX_CHARS', async () => {
  const model = spy();
  await gradeHandoff(CARD, { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' });
  const text = model.requests[0].messages[0].content;
  assert.ok(text.startsWith('## Brief\nQ: where is the explore flag read?'), 'the brief leads the card');
  assert.match(text, /## Report\n\| packages\/agent\/lib\/a\.js:12 \|/);
  assert.match(text, /## Tools used \(tool name and call count; the harness records no paths\)\nRead 3\nGrep 1\n?$/);
  assert.doesNotMatch(text, /elided by the harness/, 'a short report carries no elision note');

  const huge = { brief: `HEAD-BRIEF ${'b'.repeat(CARD_MAX_CHARS)}`, report: `HEAD-REPORT ${'r'.repeat(CARD_MAX_CHARS)}`, toolLog: [] };
  await gradeHandoff(huge, { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' });
  const clipped = model.requests[1].messages[0].content;
  assert.ok(clipped.length <= CARD_MAX_CHARS, 'the card never exceeds CARD_MAX_CHARS');
  assert.ok(clipped.startsWith('## Brief\nHEAD-BRIEF'), 'the head of the brief survives the clip');
  assert.match(clipped, /## Report\n\(Harness note: /, 'an over-long report carries the elision note');
  assert.match(clipped, /\n\(no tool calls recorded\)\n?$/, 'the tool section still reaches the card after a huge brief and report');
  assert.equal(model.requests[1].messages[0].role, 'user');
});

// --- The input budget -- the grader sees the whole report ---------------------

test('a report under REPORT_MAX_CHARS is passed verbatim, with no elision note and report_elided=false', async () => {
  // 20k chars: a Claude-helper report is ~17k in practice, so this is the realistic
  // worst case -- and under the old 8k head-only cap it was the case the grader called "truncated".
  const lines = [];
  while (lines.join('\n').length < 20000) lines.push(`| packages/agent/lib/x.js:${lines.length + 1} | row ${lines.length + 1} ${'x'.repeat(60)} |`);
  const report = `${lines.join('\n')}\nTAIL-SENTINEL: not found row`;
  assert.ok(report.length > 20000 && report.length <= REPORT_MAX_CHARS, `fixture is ${report.length} chars`);
  const model = spy();
  const result = await gradeHandoff({ brief: 'Q: x?', report, toolLog: [{ tool: 'Read', path: '7' }] }, { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' });
  const text = model.requests[0].messages[0].content;
  const shown = text.split('## Report\n')[1].split('\n\n## Tools used')[0];
  assert.equal(shown, report, 'the report is on the card verbatim');
  assert.doesNotMatch(text, /elided by the harness/);
  assert.ok(text.includes('TAIL-SENTINEL: not found row'), 'the tail of the report is on the card');
  assert.equal(result.report_chars, report.length);
  assert.equal(result.report_chars_shown, report.length);
  assert.equal(result.report_elided, false);
  assert.deepEqual(gradeToJson(result), {
    sufficient: true, coverage: 'all', inaccuracies: 0, why: 'complete',
    report_chars: report.length, report_chars_shown: report.length, report_elided: false,
  });
});

test('a report over REPORT_MAX_CHARS keeps its head AND tail around one marker, says so, and sets report_elided=true', async () => {
  const head = `HEAD-START ${'h'.repeat(20000)}`;
  const tail = `${'t'.repeat(20000)} TAIL-END`;
  const report = `${head}\nMIDDLE-ONLY-TOKEN\n${tail}`;
  const model = spy();
  const result = await gradeHandoff({ brief: 'Q: x?', report, toolLog: [] }, { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' });
  const text = model.requests[0].messages[0].content;
  const section = text.split('## Report\n')[1].split('\n\n## Tools used')[0];
  const [note, ...rest] = section.split('\n');
  const shown = rest.join('\n');
  assert.ok(shown.length <= REPORT_MAX_CHARS, `the shown report (${shown.length}) stays within REPORT_MAX_CHARS`);
  assert.ok(shown.startsWith('HEAD-START '), 'the head of the report is kept');
  assert.ok(shown.endsWith(' TAIL-END'), 'the tail of the report is kept');
  assert.equal(shown.includes('MIDDLE-ONLY-TOKEN'), false, 'the middle is what goes');
  const marker = /\n\[\.\.\. (\d+) chars elided by the harness \.\.\.\]\n/.exec(shown);
  assert.ok(marker, 'exactly one explicit elision marker sits between head and tail');
  assert.equal(shown.match(/elided by the harness \.\.\.\]/g).length, 1);
  const elided = Number(marker[1]);
  assert.equal(elided, report.length - result.report_chars_shown, 'the marker names the elided count');
  assert.equal(shown.length - marker[0].length, result.report_chars_shown, 'shown = head + tail');
  // The one line that tells the grader the gap is the harness's cut, not the worker's report ending.
  assert.match(note, /^\(Harness note: this report is \d+ chars and \d+ are shown;/);
  assert.match(note, /was NOT truncated or cut off/);
  assert.equal(result.report_chars, report.length);
  assert.equal(result.report_elided, true);
  const json = gradeToJson(result);
  assert.equal(json.report_chars, report.length);
  assert.equal(json.report_chars_shown, result.report_chars_shown);
  assert.equal(json.report_elided, true);
  assert.equal(json.sufficient, true);

  // An unavailable sample on an elided report keeps the same facts, so a census can exclude it too.
  const failed = spy({ error: Object.assign(new Error('x'), { code: 'model_not_found' }) });
  const unavailable = await gradeHandoff({ brief: 'Q: x?', report, toolLog: [] }, { completeForRole: failed.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.deepEqual(gradeToJson(unavailable), {
    unavailable: true, error: 'model_not_found', report_chars: report.length, report_chars_shown: result.report_chars_shown, report_elided: true,
  });

  // The same rule holds for a report read from report_path (the production source).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-grade-elide-'));
  try {
    const reportPath = path.join(dir, 'report.md');
    fs.writeFileSync(reportPath, report);
    const fromFile = spy();
    const viaPath = await gradeHandoff({ brief: 'Q: x?', report_path: reportPath, toolLog: [] }, { completeForRole: fromFile.completeForRole, graderModel: 'grader-pin-under-test' });
    assert.equal(viaPath.report_elided, true);
    assert.equal(viaPath.report_chars, report.length);
    assert.ok(fromFile.requests[0].messages[0].content.includes(' TAIL-END'), 'the file-read report keeps its tail too');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a tool log the harness never delivered is named unavailable; an empty one reads as none', async () => {
  const model = spy();
  await gradeHandoff({ brief: 'Q: x?', report: 'r', toolLog: null }, { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' });
  const unavailable = model.requests[0].messages[0].content;
  assert.ok(unavailable.endsWith(`\n${TOOLS_UNAVAILABLE_LINE}`), 'null toolLog -> the unavailable line');
  assert.match(TOOLS_UNAVAILABLE_LINE, /Do not read this as the worker using no tools/);

  await gradeHandoff({ brief: 'Q: x?', report: 'r', toolLog: [] }, { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.ok(model.requests[1].messages[0].content.endsWith(`\n${TOOLS_NONE_LINE}`), '[] toolLog -> the none line');

  await gradeHandoff({ brief: 'Q: x?', report: 'r' }, { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.ok(model.requests[2].messages[0].content.endsWith(`\n${TOOLS_UNAVAILABLE_LINE}`), 'a card with no toolLog key at all is also unavailable');
});

test('the named budget constants hold the realistic sizes', () => {
  assert.equal(REPORT_MAX_CHARS, 24000, 'a 20k report (~17k in practice) is passed intact');
  assert.ok(CARD_MAX_CHARS >= 24000 && CARD_MAX_CHARS <= 32000, 'the card cap is in the safe range for the pinned grader');
  assert.ok(CARD_MAX_CHARS - REPORT_MAX_CHARS - gradeModule.BRIEF_MAX_CHARS >= 2000, 'headers, the note and the tool lines have room');
});

test('the request pins the task, the grader model, the rubric and the caps', async () => {
  const model = spy();
  const brain = { getModelRegistryEntry: () => null };
  await gradeHandoff(CARD, { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test', brain });
  const request = model.requests[0];
  assert.equal(request.task, GRADE_TASK);
  assert.equal(request.task, 'explore-handoff-grade');
  assert.equal(request.model, 'grader-pin-under-test');
  assert.equal(request.maxTokens, MAX_COMPLETION_TOKENS);
  assert.equal(request.maxTokens, 4096, 'the role API ceiling, not a hand-picked 400');
  assert.equal(request.sessionId, null, 'a caller with no worker id sends null');
  assert.equal(request.timeoutMs, GRADE_TIMEOUT_MS);
  assert.equal(request.timeoutMs, 120000);
  assert.equal(request.temperature, 0);
  assert.equal(request.system, fs.readFileSync(RUBRIC_PATH, 'utf8'), 'system IS the rubric file');
  assert.equal(request.brain, brain);
});

test('the sampling counter is every EXPLORE_GRADE_EVERY-th completed hand-off', () => {
  assert.equal(EXPLORE_GRADE_EVERY, 5);
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 9, 10, 15, 20, 25, 27].filter(shouldGrade),
    [5, 10, 15, 20, 25],
  );
  for (const value of [0, -5, undefined, null, '5', 5.5, NaN]) assert.equal(shouldGrade(value), false, `${value} is not a seq`);
});

test('readGraderModel reads kv_store and reads as unset when it cannot', () => {
  const d = new Database(':memory:');
  try {
    d.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT)');
    assert.equal(readGraderModel(d), '', 'a missing row is unset');
    d.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)').run(DEFAULT_GRADER_MODEL_KV, ' grader-pin-from-kv ');
    assert.equal(readGraderModel(d), 'grader-pin-from-kv');
  } finally {
    d.close();
  }
  const bare = new Database(':memory:'); // no kv_store table at all
  try {
    assert.equal(readGraderModel(bare), '');
  } finally {
    bare.close();
  }
  assert.equal(readGraderModel(null), '');
});

// --- Budget, truncation truth, attribution -------------------

test('the call sends MAX_COMPLETION_TOKENS and deps.sessionId, and no numeric budget is left', async () => {
  const model = spy();
  await gradeHandoff(CARD, { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test', sessionId: 'w-42' });
  assert.equal(MAX_COMPLETION_TOKENS, 4096);
  assert.equal(model.requests[0].maxTokens, MAX_COMPLETION_TOKENS, 'the budget is the role API ceiling, imported');
  assert.equal(model.requests[0].sessionId, 'w-42', 'the caller sessionId rides the call');

  const anonymous = spy();
  await gradeHandoff(CARD, { completeForRole: anonymous.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.equal(anonymous.requests[0].sessionId, null, 'no sessionId reads as null, never undefined');

  // The old hand-picked ceiling is gone from the module surface AND from its source.
  assert.equal(gradeModule.GRADE_MAX_TOKENS, undefined);
  const source = fs.readFileSync(GRADE_PATH, 'utf8');
  assert.doesNotMatch(source, /maxTokens\s*:\s*\d/, 'grade.js writes no numeric maxTokens literal');
  assert.match(source, /maxTokens: MAX_COMPLETION_TOKENS/);
});

test('a max_tokens first reply is grade_truncated — not parsed, not re-asked', async () => {
  const model = spy({ content: '{"sufficient": tr', stopReason: 'max_tokens' });
  const result = await gradeHandoff(CARD, { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.deepEqual(result, { ok: false, error: 'grade_truncated', stop_reason: 'max_tokens', raw: '{"sufficient": tr', ...CARD_FACTS });
  assert.equal(model.requests.length, 1, 'a truncated reply is never re-asked at the same ceiling');
});

test('an empty reply is grade_empty with its stop reason, and no empty assistant turn is ever sent', async () => {
  const empty = spy({ content: '', stopReason: 'end_turn' });
  const result = await gradeHandoff(CARD, { completeForRole: empty.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.deepEqual(result, { ok: false, error: 'grade_empty', stop_reason: 'end_turn', ...CARD_FACTS });
  assert.equal(empty.requests.length, 1, 'no re-ask for an empty reply');

  // Whitespace-only is the same case: the retry would have carried a blank assistant turn.
  const blank = spy({ content: '  \n\t ', stopReason: 'end_turn' });
  assert.deepEqual(
    await gradeHandoff(CARD, { completeForRole: blank.completeForRole, graderModel: 'grader-pin-under-test' }),
    { ok: false, error: 'grade_empty', stop_reason: 'end_turn', ...CARD_FACTS },
  );
  assert.equal(blank.requests.length, 1);

  // No call ever put an empty assistant message on the wire.
  for (const request of [...empty.requests, ...blank.requests]) {
    for (const message of request.messages) {
      if (message.role === 'assistant') assert.notEqual(message.content.trim(), '');
    }
  }
});

test('a non-empty unparsable first reply still gets ONE re-ask; a truncated retry is grade_truncated', async () => {
  const prose = 'I could not find the flag, so I stopped.';
  const model = spy({ contents: [prose, '{"sufficient": tr'], stopReasons: ['end_turn', 'max_tokens'] });
  const result = await gradeHandoff(CARD, { completeForRole: model.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.deepEqual(result, { ok: false, error: 'grade_truncated', stop_reason: 'max_tokens', raw: '{"sufficient": tr', ...CARD_FACTS });
  assert.equal(model.requests.length, 2, 'exactly one re-ask');
  const retry = model.requests[1].messages;
  assert.equal(retry.length, 3);
  assert.equal(retry[1].role, 'assistant');
  assert.equal(retry[1].content, prose, 'the re-ask carries the first text (non-empty)');

  const truncated = gradeToJson(result);
  assert.equal(truncated.unavailable, true);
  assert.equal(truncated.error, 'grade_truncated');
  assert.equal(truncated.stop_reason, 'max_tokens');
  assert.equal(truncated.raw, '{"sufficient": tr');
  assert.ok(truncated.raw.length > 0, 'a truncated sample keeps its cut-off text');

  const empty = gradeToJson({ ok: false, error: 'grade_empty', stop_reason: 'end_turn' });
  assert.deepEqual(empty, { unavailable: true, error: 'grade_empty', stop_reason: 'end_turn' });
  assert.equal('raw' in empty, false, 'an empty reply has no raw to keep');

  // A two-prose outcome stays grade_unparsed and now names the stop reason of the reply it keeps.
  const proseTwice = spy({ contents: [prose, 'still prose'], stopReasons: ['end_turn', 'end_turn'] });
  const unparsed = await gradeHandoff(CARD, { completeForRole: proseTwice.completeForRole, graderModel: 'grader-pin-under-test' });
  assert.equal(unparsed.ok, false);
  assert.equal(unparsed.error, 'grade_unparsed');
  assert.equal(unparsed.stop_reason, 'end_turn');
  assert.equal(unparsed.raw, 'still prose');
  assert.deepEqual(gradeToJson(unparsed), { unavailable: true, error: 'grade_unparsed', stop_reason: 'end_turn', raw: 'still prose', ...CARD_FACTS });
});

// --- the store-side contract (temp db) -----------------------------------------------

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain');
const store = require('../lib/helper-rules/store');
const customWrites = require('../loops/brain-custom-writes');
const { GRADER_MODEL_KEY, GRADER_MODEL_SEED, ensureHelperRulesSchema } = require('../brain/helper-rules-schema');

const EXPLORE_CELL = 'explore|default|claude';

let dir;
let db;

test.before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-helper-rules-grade-'));
  cloneDb(dir);
  db = brain.getDb();
});

test.after(() => {
  try { brain.closeDb(true); } catch { /* expected: the handle may already be closed by a failed initDb */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('helperRulesSetGrade writes grade_json, re-evaluates the cell, and is wired to the owner path', () => {
  const cell = `${EXPLORE_CELL}-graded`;
  for (let index = 0; index < 10; index += 1) {
    store.recordOutcome(db, { id: `deleg-graded-${index}`, cell_key: cell, kind: 'explore', decision: 'handoff', helper_usd: 0.1, facts_json: { terminal_status: 'report_ready', report_source: 'report', report_citation_rows: 3 } }); // a measured row carries facts
  }
  assert.equal(store.readCellState(db, cell), 'on', '10 ungraded hand-offs trip no explore rule');

  // The first nine grades are stored and the cell keeps its verdict; the tenth flips it.
  for (let index = 0; index < 10; index += 1) {
    const grade = gradeToJson({ ok: true, sufficient: false, coverage: 'little', inaccuracies: 0, why: 'missing the flag' });
    const result = store.setGrade(db, `deleg-graded-${index}`, grade);
    assert.equal(result.updated, true);
    assert.equal(result.cell.cell_key, cell);
  }
  assert.equal(store.readCellState(db, cell), 'off');
  const events = db.prepare('SELECT * FROM helper_rule_events WHERE cell_key = ? ORDER BY id').all(cell);
  assert.equal(events.length, 1);
  assert.equal(events[0].to_state, 'off');
  assert.equal(events[0].reason, 'sufficient_rate_below_0.7');
  assert.equal(JSON.parse(events[0].evidence_json).graded, 10);
  assert.equal(JSON.parse(db.prepare('SELECT grade_json FROM helper_outcomes WHERE id = ?').get('deleg-graded-0').grade_json).sufficient, false);

  // An unavailable sample is stored as such and stays out of the sufficient rate.
  const unavailable = gradeToJson({ ok: false, error: 'grader_model_unset' });
  store.setGrade(db, 'deleg-graded-0', unavailable);
  assert.deepEqual(JSON.parse(db.prepare('SELECT grade_json FROM helper_outcomes WHERE id = ?').get('deleg-graded-0').grade_json), { unavailable: true, error: 'grader_model_unset' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM helper_rule_events WHERE cell_key = ?').get(cell).n, 1, 'a re-grade of the same row changes no state');

  // A missing row is not an error (the grade arrives fire-and-forget).
  assert.deepEqual(store.setGrade(db, 'never-opened', unavailable), { updated: false });

  // The owner-path wrapper (CUSTOM_BRAIN_CALLS) reaches the same write.
  assert.equal(typeof customWrites.helperRulesSetGrade, 'function');
  assert.equal(customWrites.helperRulesSetGrade('deleg-graded-9', gradeToJson({ ok: true, sufficient: true, coverage: 'all', inaccuracies: 0, why: 'ok' })).updated, true);
  assert.equal(JSON.parse(db.prepare('SELECT grade_json FROM helper_outcomes WHERE id = ?').get('deleg-graded-9').grade_json).sufficient, true);
});

test('closeOutcome returns the row seq alongside the cell (the grader sampling counter)', () => {
  const cell = `${EXPLORE_CELL}-seq`;
  store.recordOutcome(db, { id: 'deleg-seq-1', cell_key: cell, kind: 'explore', decision: 'open' });
  store.recordOutcome(db, { id: 'deleg-seq-2', cell_key: cell, kind: 'explore', decision: 'open' });
  const closed = store.closeOutcome(db, 'deleg-seq-2', { decision: 'handoff', report_rows: 2 });
  assert.equal(closed.closed, true);
  assert.equal(closed.seq, 2);
  assert.equal(closed.cell.cell_key, cell);
  assert.equal(store.closeOutcome(db, 'never-opened', { decision: 'fallback' }).seq, undefined);
});

test('the grader pin is seeded once and never overwrites the stored value', () => {
  assert.equal(db.prepare('SELECT value FROM kv_store WHERE key = ?').get(GRADER_MODEL_KEY).value, GRADER_MODEL_SEED);
  assert.equal(GRADER_MODEL_SEED, 'claude-opus-5-5');
  db.prepare('UPDATE kv_store SET value = ? WHERE key = ?').run('grader-replaced', GRADER_MODEL_KEY);
  ensureHelperRulesSchema(db); // idempotent: the seed is INSERT OR IGNORE
  assert.equal(db.prepare('SELECT value FROM kv_store WHERE key = ?').get(GRADER_MODEL_KEY).value, 'grader-replaced');
  db.prepare('UPDATE kv_store SET value = ? WHERE key = ?').run(GRADER_MODEL_SEED, GRADER_MODEL_KEY);
});

// --- The delegate card and the cross-family pin --------------

const { GRADER_MODEL_ALT_KEY, GRADER_MODEL_ALT_SEED } = require('../brain/helper-rules-schema');
const {
  DELEGATE_MODEL_ALT_KV,
  GRADE_SKIPPED_SAME_FAMILY,
  gradeDelegate,
  graderForWorker,
  readGraderModelAlt,
} = require('../lib/helper-rules/grade');
const { parseModelId } = require('../llm/model-id-grammar');

test('the alt pin is seeded empty and read exactly like the primary pin', () => {
  assert.equal(DELEGATE_MODEL_ALT_KV, GRADER_MODEL_ALT_KEY);
  assert.equal(GRADER_MODEL_ALT_SEED, '');
  assert.equal(db.prepare('SELECT value FROM kv_store WHERE key = ?').get(GRADER_MODEL_ALT_KEY).value, '');
  assert.equal(readGraderModelAlt(db), '');
  assert.equal(readGraderModelAlt({}), '', 'a handle with no prepare() reads as unset');

  // The family comparison is the repo's model-identity grammar, injected by the caller.
  const identityFamilyOf = (modelId) => parseModelId(modelId).identity.family;
  assert.equal(identityFamilyOf('claude-opus-5-5'), 'claude-opus');
  assert.equal(identityFamilyOf('claude-opus-4-9'), 'claude-opus');
  // The seeded pin's own family, with an empty alt: SKIPPED, never graded by itself.
  assert.deepEqual(graderForWorker({ db, workerModel: GRADER_MODEL_SEED, identityFamilyOf }), {
    model: null,
    skipped: GRADE_SKIPPED_SAME_FAMILY,
  });
  // Another family keeps the primary pin.
  assert.deepEqual(graderForWorker({ db, workerModel: 'deepseek-v4p1-flash', identityFamilyOf }), {
    model: GRADER_MODEL_SEED,
    skipped: null,
  });

  db.prepare('UPDATE kv_store SET value = ? WHERE key = ?').run('deepseek-judge-1', GRADER_MODEL_ALT_KEY);
  try {
    assert.equal(readGraderModelAlt(db), 'deepseek-judge-1');
    assert.deepEqual(graderForWorker({ db, workerModel: 'claude-opus-4-9', identityFamilyOf }), {
      model: 'deepseek-judge-1',
      skipped: null,
    });
    assert.deepEqual(graderForWorker({ db, workerModel: 'deepseek-v4p1-flash', identityFamilyOf }), {
      model: GRADER_MODEL_SEED,
      skipped: null,
    });
  } finally {
    db.prepare('UPDATE kv_store SET value = ? WHERE key = ?').run(GRADER_MODEL_ALT_SEED, GRADER_MODEL_ALT_KEY);
  }
});

test('the delegate card reads a long report from its file and keeps its tail', async () => {
  const reportPath = path.join(dir, 'delegate-report.md');
  const briefPath = path.join(dir, 'delegate-brief.md');
  fs.writeFileSync(briefPath, 'Deliverable: the --json flag, with one test.\n');
  fs.writeFileSync(reportPath, `HEAD-the flag landed in bin/report.js\n${'x'.repeat(50000)}\nTAIL-unresolved: the schema is undocumented\n`);
  const model = spy({ content: '{"sufficient": true, "why": "done", "confidence": "high"}' });
  try {
    const result = await gradeDelegate(
      { brief_path: briefPath, report_path: reportPath, last_message_path: null, touched_paths_n: 2, label: 'accepted', toolLog: [] },
      { completeForRole: model.completeForRole, graderModel: GRADER_MODEL_SEED, sessionId: 'w-3' },
    );
    assert.equal(result.ok, true);
    const text = model.requests[0].messages[0].content;
    assert.ok(text.length <= CARD_MAX_CHARS);
    assert.match(text, /Deliverable: the --json flag/);
    assert.match(text, /HEAD-the flag landed in bin\/report\.js/);
    assert.match(text, /TAIL-unresolved: the schema is undocumented/);
    assert.match(text, /…\[elided \d+ chars\]…/);
    assert.equal(model.requests[0].task, 'delegate-outcome-grade');
  } finally {
    fs.rmSync(reportPath, { force: true });
    fs.rmSync(briefPath, { force: true });
  }
});
