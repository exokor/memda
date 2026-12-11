'use strict';

// The WHOLE source-fidelity check, pure half included.
//
// The pure half (lib/source-check.js: the judge prompt, the reply parser, the quote check, the
// classification table, the notice) is exercised with LITERAL passages and LITERAL judge output --
// no fixture DB, no clock, no network, no model. The handler half adds the empty-draft error, the
// status mapping, the voice result staying byte-for-byte what it was, and the notice reaching the
// tools/call content[].
//
// Every corpus read and every judge call here is an injected stub (`deps.fetchCorpus` /
// `deps.complete`): no test in this file makes a network call or a model call. The one tools/call case
// runs with MEMDA_CTM_API_DISABLED=1 so its corpus read cannot leave the process either, and the one
// transport test installs its own `globalThis.fetch` and puts it back.
//
// The caller-budget cases are NOT here: the merge pushed this file over its
// line budget, so those cases moved to tests/writing-check-list-verdict.test.js.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { runWritingCheck } = require('../memory/writing-check-run');
const { runSourceCheck, extractReplyText } = require('../memory/source-check-run');
const { checkDraft } = require('../lib/writing-check');
const {
  JUDGE_INSTRUCTION,
  MAX_UNUSED_FACTS,
  buildJudgePrompt,
  parseJudgeResult,
  verifyQuote,
  composeEvidence,
  evidenceNotice,
  normaliseClaim,
} = require('../lib/source-check');
const { buildVoicePack, DEFAULT_K, makePrivateQuoteLookup } = require('../memory/writing-pack');
// The two revision-judge parsers, exercised PURE (literal replies, no model).
const { parseScope, parseClaims } = require('../lib/revision-judge');
const { createTempBrain, callMcp } = require('../tests/helpers/mcp-call');

const { setup, teardown } = createTempBrain('memda-source-check-');

// The flags this file pins for determinism: the register scorer (network) stays out of the way, and
// the pack's learned band falls back to its constant. MEMDA_SOURCE_CHECK itself is set per test.
const PINNED_ENV = { MEMDA_WRITING_PAIRS: '0', MEMDA_VOICE_LEARNED_BAND: '0' };
const savedEnv = {};

const DRAFT = 'The example routine now reads the cached result instead of recomputing it, and the retry '
  + 'count is unchanged.\n\nThe example note keeps the short summary and moves the rest to an appendix.';
// `parent_agent_session_id` is the caller identity the source comparison is scoped to: the
// same key the MCP caller door injects, which lib/agent-memory-tools.js:508 reads first.
const ARGS = { draft: DRAFT, genre: 'evaluation', surface: 'doc', parent_agent_session_id: 'sess-caller' };

const PASSAGE = {
  id: 'F1',
  at: '2026-11-01T10:00:00Z',
  tool: 'Read src/limits.js',
  text: 'The default limit is 120 requests per minute.',
};

before(() => {
  setup();
  for (const [name, value] of Object.entries(PINNED_ENV)) {
    savedEnv[name] = process.env[name];
    process.env[name] = value;
  }
});

after(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  teardown();
});

/** Run `fn` with one env flag set (never at module top level; always restored). */
async function withFlag(name, value, fn) {
  const saved = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
}

/** The corpus body the route answers with, as the client hands it over. */
function corpusReply(overrides = {}) {
  return {
    ok: true,
    session_id: 'sess-caller',
    passages: [PASSAGE],
    quantities: { draft: ['42'], not_in_sources: ['42'] },
    stats: { files: 1, bytes: 2048, authored_excluded: 0 },
    gaps: [],
    remote: [],
    ...overrides,
  };
}

const JUDGE_EMPTY = JSON.stringify({ claims: [], omitted: [] });

// The expected reply shape, answered literally: an absence claim + the quote that shows the thing happened.
const BLOCKING_JUDGE = JSON.stringify({
  claims: [{
    text: 'Nobody has raised the request limit.',
    type: 'absence',
    sources_say: 'has_evidence',
    quote: 'The default limit is 120 requests per minute.',
  }],
  omitted: [],
});

// Verbatim: the sentence the notice must carry when a blocking finding is NOT disputed.
const BLOCKING_SENTENCE = 'A blocking finding names a sentence a source this session read contradicts: '
  + 'change the sentence, or re-run the check with `disputed` naming the claim and why the source '
  + 'does not contradict it. Publishing that sentence as the owner is held until then.';

/** A recording `deps` pair: counts every corpus read and every judge call it is asked for. */
function recordingDeps(overrides = {}) {
  const calls = { fetch: 0, complete: 0 };
  return {
    calls,
    deps: {
      fetchCorpus: async () => { calls.fetch += 1; return corpusReply(); },
      complete: async () => { calls.complete += 1; return JUDGE_EMPTY; },
      ...overrides,
    },
  };
}

/**
 * The baseline result for one draft: `checkDraft` over the owner's pack. This is what `runWritingCheck`
 * returned before the change, reproduced from the same public surface, so a deep-equal against it is the
 * "same result as before" check the acceptance criteria ask for.
 */
function baselineCheckResult(args = ARGS) {
  const genre = String(args.genre || '').trim();
  const surface = String(args.surface || '').trim();
  const venue = args.venue ? String(args.venue) : null;
  const pack = buildVoicePack({ genre, surface, venue, k: DEFAULT_K });
  const factBudget = pack.fact_budget || {};
  // With the writing-note store on (the default) the pack's rules are notes, the check is handed the
  // stated notes' avoid phrases, and the result carries the rules for the destination. This fixture
  // holds no writing note, so both are empty: the reference states that instead of assuming it.
  const noteStore = require('../brain/agent-memory-writing').writingRulesEnabled();
  if (noteStore) assert.deepEqual(pack.rules, [], 'the fixture holds no writing note');
  const result = checkDraft(String(args.draft ?? ''), {
    genre,
    surface,
    venue,
    band: pack.band,
    rules: pack.rules,
    maxAnchors: pack.fact_budget ? factBudget.max_anchors : null,
    forbid: factBudget.forbid || null,
    privateQuoteLookup: makePrivateQuoteLookup(),
  });
  return {
    ...result,
    band: pack.band,
    coverage: pack.coverage,
    ...(noteStore ? { rule_surface: require('@memda/shared/owner-sinks').ruleSurfaceOf(surface), rules: [] } : {}),
  };
}

/** The six voice keys compared across statuses. */
const VOICE_KEYS = ['ok', 'metrics', 'violations', 'notes', 'band', 'coverage'];

/** Whether this evidence block is itself a disclosure (a finding, a gap, or a status that says so). */
function evidenceNoticeIsEmpty(evidence) {
  return evidence.findings.length === 0 && evidence.coverage.gaps.length === 0
    && !['no_sources', 'corpus_unavailable', 'judge_unavailable', 'judge_timeout'].includes(evidence.status);
}

/** A corpus body with no number findings, so a judge finding is the only one in the result. */
function judgeOnlyCorpus() {
  return corpusReply({ quantities: { draft: [], not_in_sources: [] } });
}

test('a call with the draft under the wrong key rejects with draft_required', async () => {
  await assert.rejects(
    () => runWritingCheck({ text: 'some words' }),
    (error) => {
      assert.equal(error.code, 'draft_required');
      assert.ok(error.message.includes('draft'), error.message);
      return true;
    },
  );
});

test('an empty, whitespace-only or non-string draft rejects the same way', async () => {
  for (const draft of ['', '  \n', 42, undefined, null, {}]) {
    await assert.rejects(
      () => runWritingCheck({ draft }),
      (error) => {
        assert.equal(error.code, 'draft_required', `draft=${JSON.stringify(draft)}`);
        assert.ok(error.message.includes('draft'));
        return true;
      },
    );
  }
});

test('through tools/call the response is an error, not a verdict on nothing', async () => {
  const { body } = await callMcp({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'memda_writing_check', arguments: { text: 'some words' } },
  });

  assert.equal(body.result.isError, true);
  assert.ok(body.result.content[0].text.includes('draft'), body.result.content[0].text);
  assert.equal(body.result.structuredContent, undefined);
});

test('with MEMDA_SOURCE_CHECK=0 a valid draft returns the pre-change result, byte for byte', async () => {
  const { calls, deps } = recordingDeps();
  const result = await withFlag('MEMDA_SOURCE_CHECK', '0', () => runWritingCheck(ARGS, deps));

  assert.equal(result.evidence.status, 'off');
  assert.equal(calls.fetch, 0, 'the flag off makes no corpus call');
  assert.equal(calls.complete, 0, 'and no judge call');
  // Adds `budget_ms` / `skipped_phases`, which describe the CALLER's deadline and are not
  // part of the voice verdict, so they are dropped beside `evidence` for this comparison -- the same
  // "keys later packages added" filter used in writing-pack-quality.test.js.
  const { evidence, budget_ms: _budget, skipped_phases: _skipped, ...voice } = result;
  assert.deepEqual(voice, baselineCheckResult());
});

test('the status mapping, with no call a status says was not made', async () => {
  // off -- the flag, with recordings in place to prove nothing was fetched.
  const noCaller = recordingDeps();
  const { parent_agent_session_id: _id, ...anonymous } = ARGS;
  const anonymousResult = await runWritingCheck(anonymous, noCaller.deps);
  assert.equal(anonymousResult.evidence.status, 'corpus_unavailable');
  assert.deepEqual(noCaller.calls, { fetch: 0, complete: 0 }, 'no session identity, no corpus read');

  const off = recordingDeps();
  const offResult = await withFlag('MEMDA_SOURCE_CHECK', '0', () => runWritingCheck(ARGS, off.deps));
  assert.equal(offResult.evidence.status, 'off');
  assert.deepEqual(off.calls, { fetch: 0, complete: 0 });

  // skipped -- the caller said so, which also fetches nothing.
  const skipped = recordingDeps();
  const skippedResult = await runWritingCheck({ ...ARGS, evidence: false }, skipped.deps);
  assert.equal(skippedResult.evidence.status, 'skipped');
  assert.deepEqual(skipped.calls, { fetch: 0, complete: 0 });

  // corpus_unavailable -- the read threw.
  const throwing = recordingDeps({
    fetchCorpus: async () => { throw Object.assign(new Error('stub transport down'), { code: 'corpus_stub_failed' }); },
  });
  const unavailable = await runWritingCheck(ARGS, throwing.deps);
  assert.equal(unavailable.evidence.status, 'corpus_unavailable');
  assert.equal(throwing.calls.complete, 0);

  // no_sources -- a corpus with no passage sharing a term with the draft: the judge is never asked.
  const empty = recordingDeps({ fetchCorpus: async () => corpusReply({ passages: [] }) });
  const noSources = await runWritingCheck(ARGS, empty.deps);
  assert.equal(noSources.evidence.status, 'no_sources');
  assert.equal(empty.calls.complete, 0);

  // judge_unavailable -- the judge threw. The corpus number check still ran, so its finding is here.
  const failedJudge = recordingDeps({
    complete: async () => { throw Object.assign(new Error('stub judge down'), { code: 'judge_stub_failed' }); },
  });
  const judgeUnavailable = await runWritingCheck(ARGS, failedJudge.deps);
  assert.equal(judgeUnavailable.evidence.status, 'judge_unavailable');
  assert.deepEqual(judgeUnavailable.evidence.findings.map((finding) => finding.code), ['quantity_not_in_sources']);

  // judge_timeout -- the judge outlives the deadline. Same number finding, a different status.
  const slowJudge = recordingDeps({
    complete: () => new Promise(() => {}),
    deadlineMs: 20,
  });
  const timedOut = await runWritingCheck(ARGS, slowJudge.deps);
  assert.equal(timedOut.evidence.status, 'judge_timeout');
  assert.deepEqual(timedOut.evidence.findings.map((finding) => finding.code), ['quantity_not_in_sources']);

  // ran -- a judge that answers leaves the status at ran.
  const ran = recordingDeps();
  const ranResult = await runWritingCheck(ARGS, ran.deps);
  assert.equal(ranResult.evidence.status, 'ran');
  assert.equal(ranResult.evidence.ok, true);
});

// ---------------------------------------------------------------------------------------------
// The transport deadline outlasts the check's own worst case, and a `corpus_unavailable` names the
// branch that produced it. Both inner deadlines are read from the modules' exports, never literals.
// ---------------------------------------------------------------------------------------------

test('the stdio proxy deadline for memda_writing_check outlasts the check\'s worst case', () => {
  const { SOURCE_CORPUS_TIMEOUT_MS } = require('../memory/source-corpus-client');
  const { JUDGE_DEADLINE_MS } = require('../lib/source-check');
  // The row lives on the split stdio entry's shared state object (bin/memda-mcp-stdio/init/01.js),
  // set when the loader runs. Requiring the loader is inert -- its proxy body only runs as the entry
  // point -- which is how the existing mcp-daemon-breaker test loads the same seam in-process.
  require('../bin/memda-mcp-stdio');
  const { TOOL_PROXY_TIMEOUTS_MS } = require('../bin/memda-mcp-stdio/state');

  assert.equal(TOOL_PROXY_TIMEOUTS_MS.memda_writing_check, 320000);
  assert.equal(TOOL_PROXY_TIMEOUTS_MS.memda_writing_pack, 300000);
  assert.ok(
    TOOL_PROXY_TIMEOUTS_MS.memda_writing_check >= SOURCE_CORPUS_TIMEOUT_MS + JUDGE_DEADLINE_MS,
    `memda_writing_check row ${TOOL_PROXY_TIMEOUTS_MS.memda_writing_check} must outlast the corpus leash `
      + `${SOURCE_CORPUS_TIMEOUT_MS} + the judge deadline ${JUDGE_DEADLINE_MS}`,
  );
});

test('no caller session is corpus_unavailable with a no_caller_session reason', async () => {
  const result = await runSourceCheck({
    draft: DRAFT,
    callerSessionId: '',
    deps: { fetchCorpus: async () => { throw new Error('no caller session makes no corpus call'); } },
  });
  assert.equal(result.status, 'corpus_unavailable');
  assert.equal(result.reason, 'no_caller_session');
});

test('a corpus read that throws is corpus_unavailable with fetch_threw:<code>', async () => {
  const withCode = await runSourceCheck({
    draft: DRAFT,
    callerSessionId: 'sess-caller',
    deps: { fetchCorpus: async () => { throw Object.assign(new Error('stub transport down'), { code: 'corpus_stub_failed' }); } },
  });
  assert.equal(withCode.status, 'corpus_unavailable');
  assert.equal(withCode.reason, 'fetch_threw:corpus_stub_failed');

  // An error with no `code` names only the class fallback, never the error's message text.
  const noCode = await runSourceCheck({
    draft: DRAFT,
    callerSessionId: 'sess-caller',
    deps: { fetchCorpus: async () => { throw new Error('a message that must not reach evidence'); } },
  });
  assert.equal(noCode.reason, 'fetch_threw:error');
  assert.ok(!noCode.reason.includes('must not reach'), noCode.reason);
});

test('a corpus that is not ok is corpus_unavailable with corpus_not_ok:<reason>', async () => {
  const notOk = await runSourceCheck({
    draft: DRAFT,
    callerSessionId: 'sess-caller',
    deps: { fetchCorpus: async () => ({ ok: false, reason: 'ctm_api_required' }) },
  });
  assert.equal(notOk.status, 'corpus_unavailable');
  assert.equal(notOk.reason, 'corpus_not_ok:ctm_api_required');

  // An ok:false corpus with no reason falls back to the literal 'unknown'.
  const noReason = await runSourceCheck({
    draft: DRAFT,
    callerSessionId: 'sess-caller',
    deps: { fetchCorpus: async () => ({ ok: false }) },
  });
  assert.equal(noReason.reason, 'corpus_not_ok:unknown');

  // A corpus that is not an object at all is `malformed`, never a thrown TypeError.
  for (const body of [null, 'nope', 42]) {
    const malformed = await runSourceCheck({
      draft: DRAFT,
      callerSessionId: 'sess-caller',
      deps: { fetchCorpus: async () => body },
    });
    assert.equal(malformed.status, 'corpus_unavailable');
    assert.equal(malformed.reason, 'malformed', `corpus=${JSON.stringify(body)}`);
  }
});

test('the statuses that are not a corpus branch carry an empty reason', async () => {
  const ran = await runSourceCheck({ draft: DRAFT, callerSessionId: 'sess-caller', deps: recordingDeps().deps });
  assert.equal(ran.status, 'ran');
  assert.equal(ran.reason, '');

  const noSources = await runSourceCheck({
    draft: DRAFT,
    callerSessionId: 'sess-caller',
    deps: recordingDeps({ fetchCorpus: async () => corpusReply({ passages: [] }) }).deps,
  });
  assert.equal(noSources.status, 'no_sources');
  assert.equal(noSources.reason, '');

  const off = await withFlag('MEMDA_SOURCE_CHECK', '0', () => runSourceCheck({
    draft: DRAFT,
    callerSessionId: 'sess-caller',
    deps: recordingDeps().deps,
  }));
  assert.equal(off.status, 'off');
  assert.equal(off.reason, '');

  // skipped -- the caller said so: statusEvidence's own default reason is ''.
  const skipped = await runWritingCheck({ ...ARGS, evidence: false }, recordingDeps().deps);
  assert.equal(skipped.evidence.status, 'skipped');
  assert.equal(skipped.evidence.reason, '');

  // judge_timeout is a failure INSIDE the compared pass, not a corpus branch: still ''.
  const timedOut = await runSourceCheck({
    draft: DRAFT,
    callerSessionId: 'sess-caller',
    deps: recordingDeps({ complete: () => new Promise(() => {}), deadlineMs: 20 }).deps,
  });
  assert.equal(timedOut.status, 'judge_timeout');
  assert.equal(timedOut.reason, '');
});

test('(schema): evidence.reason is a declared string field', () => {
  const { VOICE_CHECK_OUTPUT_SCHEMA } = require('../lib/mcp-writing-schemas');
  assert.deepEqual(VOICE_CHECK_OUTPUT_SCHEMA.properties.evidence.properties.reason, { type: 'string' });
});

test('the voice keys are deep-equal to the baseline result in every status', async () => {
  const baseline = await withFlag('MEMDA_SOURCE_CHECK', '0', () => runWritingCheck(ARGS, recordingDeps().deps));
  assert.equal(baseline.evidence.status, 'off');
  const { evidence: _baseline, ...baselineVoice } = baseline;

  const results = [
    await runWritingCheck(ARGS, recordingDeps().deps), // ran
    await runWritingCheck({ ...ARGS, evidence: false }, recordingDeps().deps), // skipped
    await runWritingCheck(ARGS, recordingDeps({ fetchCorpus: async () => corpusReply({ passages: [] }) }).deps), // no_sources
    await runWritingCheck(ARGS, recordingDeps({ fetchCorpus: async () => { throw new Error('down'); } }).deps), // corpus_unavailable
    await runWritingCheck(ARGS, recordingDeps({ complete: async () => { throw new Error('down'); } }).deps), // judge_unavailable
    await runWritingCheck(ARGS, recordingDeps({ complete: () => new Promise(() => {}), deadlineMs: 20 }).deps), // judge_timeout
  ];
  assert.equal(new Set(results.map((result) => result.evidence.status)).size, 6, 'all six statuses are covered');

  for (const result of results) {
    for (const key of VOICE_KEYS) {
      assert.deepEqual(result[key], baselineVoice[key], `${result.evidence.status}: ${key} moved`);
    }
    // The only keys the change may add are `evidence` and -- when it has something to disclose -- the
    // notice, which is a string about counts and gap codes, never part of the voice verdict. The two
    // Budget keys are compared here rather than filtered: no call in this test sets a deadline, so
    // both sides carry the same 25,000 ms / [] (and a filter here would hide a budget that moved).
    const { evidence, evidence_notice: notice, ...voice } = result;
    assert.deepEqual(voice, baselineVoice, `${result.evidence.status}: no voice key changed`);
    assert.equal(notice === undefined, evidenceNoticeIsEmpty(result.evidence), `${result.evidence.status}: notice presence`);
  }
});

test('(notice): the notice is the FIRST key when the evidence block has a finding', async () => {
  const deps = recordingDeps({ fetchCorpus: async () => judgeOnlyCorpus(), complete: async () => BLOCKING_JUDGE });
  const result = await runWritingCheck(ARGS, deps.deps);

  assert.equal(result.evidence.ok, false);
  assert.equal(result.evidence.findings.length, 1);
  assert.equal(result.evidence.findings[0].code, 'absence_contradicted');
  assert.equal(result.evidence.findings[0].quote_verified, true);
  assert.equal(Object.keys(result)[0], 'evidence_notice');
  assert.ok(result.evidence_notice.includes('1 finding(s)'), result.evidence_notice);
});

test('(notice): the blocking sentence appears only while a blocking finding is undisputed', async () => {
  const blockingDeps = () => recordingDeps({ fetchCorpus: async () => judgeOnlyCorpus(), complete: async () => BLOCKING_JUDGE });

  // One blocking finding, not disputed -> the notice says what to do with it.
  const blocking = await runWritingCheck(ARGS, blockingDeps().deps);
  assert.equal(blocking.evidence.ok, false);
  assert.ok(blocking.evidence_notice.includes(BLOCKING_SENTENCE), blocking.evidence_notice);

  // The SAME finding, disputed with a reason -> the finding stays, the holding sentence does not.
  const disputed = await runWritingCheck({
    ...ARGS,
    disputed: [{ claim: 'Nobody has raised the request limit.', reason: 'the 11-03 release notes raise it' }],
  }, blockingDeps().deps);
  assert.equal(disputed.evidence.ok, true);
  assert.ok(disputed.evidence_notice.includes('1 finding(s) (0 blocking)'), disputed.evidence_notice);
  assert.ok(!disputed.evidence_notice.includes(BLOCKING_SENTENCE), disputed.evidence_notice);

  // Advisory-only evidence (a number finding on a `ran` pass) -> nothing is held, nothing to change.
  const advisory = await runWritingCheck(ARGS, recordingDeps().deps);
  assert.ok(advisory.evidence_notice.includes('1 finding(s) (0 blocking)'), advisory.evidence_notice);
  assert.ok(!advisory.evidence_notice.includes(BLOCKING_SENTENCE));

  // A status-only notice with no blocking finding at all -> same.
  const noSources = await runWritingCheck(ARGS, recordingDeps({ fetchCorpus: async () => corpusReply({ passages: [] }) }).deps);
  assert.equal(noSources.evidence.status, 'no_sources');
  assert.ok(!noSources.evidence_notice.includes(BLOCKING_SENTENCE));
});

test('(handler): a dispute reason shorter than 20 characters is rejected', async () => {
  await assert.rejects(
    () => runWritingCheck({ ...ARGS, disputed: [{ claim: 'Nobody has raised the request limit.', reason: 'too short' }] }),
    (error) => {
      assert.equal(error.code, 'dispute_reason_required');
      return true;
    },
  );
  // A reason with a sentence in it is accepted, and the claim it names is matched onto the finding.
  const deps = recordingDeps({ fetchCorpus: async () => judgeOnlyCorpus(), complete: async () => BLOCKING_JUDGE });
  const result = await runWritingCheck({
    ...ARGS,
    disputed: [{ claim: 'Nobody has raised the request limit.', reason: 'the 11-03 release notes raise it' }],
  }, deps.deps);
  assert.equal(result.evidence.findings[0].disputed, true);
  assert.equal(result.evidence.ok, true);
  // The dispute clears the failure, not the finding: the notice still reports it, as 0 blocking.
  assert.ok(result.evidence_notice.includes('1 finding(s) (0 blocking)'), result.evidence_notice);
});

test('the notice is in both structuredContent (first key) and the content[] text', async () => {
  // MEMDA_CTM_API_DISABLED=1 keeps the corpus read inside the process: the client refuses before any
  // socket is opened, which is exactly the corpus_unavailable path the notice must disclose.
  const { body } = await withFlag('MEMDA_CTM_API_DISABLED', '1', () => callMcp({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'memda_writing_check',
      arguments: { draft: DRAFT, genre: 'evaluation', surface: 'doc', parent_agent_session_id: 'sess-caller' },
    },
  }));

  const structured = body.result.structuredContent;
  assert.equal(structured.evidence.status, 'corpus_unavailable');
  assert.equal(Object.keys(structured)[0], 'evidence_notice');
  const texts = body.result.content.map((part) => part.text);
  assert.ok(texts.some((text) => text.includes(structured.evidence_notice)),
    'the notice rides the content[] text a client shows the model');
});

test('each failure class logs once per reason, with the error class only', async () => {
  // `_loggedReasons` is per process and per module instance, so this test takes its own fresh copy:
  // two identical failures must produce exactly ONE line, and nothing else in this file may have
  // emitted that reason first.
  const modulePath = require.resolve('../memory/source-check-run');
  const cached = require.cache[modulePath];
  delete require.cache[modulePath];
  const fresh = require('../memory/source-check-run');
  assert.notEqual(fresh.runSourceCheck, runSourceCheck, 'a fresh copy, so no other test has spent this reason');

  const lines = [];
  const savedError = console.error;
  console.error = (...parts) => lines.push(parts.join(' '));
  try {
    const deps = {
      fetchCorpus: async () => { throw Object.assign(new Error(`could not read ${DRAFT}`), { code: 'corpus_stub_failed' }); },
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await fresh.runSourceCheck({ draft: DRAFT, callerSessionId: 'sess-caller', deps });
      assert.equal(result.status, 'corpus_unavailable');
    }
  } finally {
    console.error = savedError;
    require.cache[modulePath] = cached;
  }

  assert.deepEqual(lines, ['[source-check] catch (reason=corpus_fetch_failed class=corpus_stub_failed)']);
  assert.ok(!lines[0].includes(DRAFT), 'no draft text in a log line');
  assert.ok(!lines[0].includes('could not read'), 'no error message in a log line');
});

test('sourceCorpus sends CTM the runtime bearer every other CTM read sends', async () => {
  // CTM's route refuses a caller without the runtime bearer
  // (packages/ctm/lib/api/source-corpus.js requireRuntimeBearer). The read goes through the one
  // authenticated client, so this pins the header at the wire: a stubbed fetch, no socket, no port.
  // The corpus client is an ordinary module beside the split client; the split entry no longer
  // carries the name.
  const client = require('../memory/source-corpus-client');
  assert.equal(require('../memory/ctm-context-client').sourceCorpus, undefined);
  const seen = [];
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    seen.push({ url, options });
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, session_id: 'sess-caller', passages: [] }) };
  };
  let result;
  try {
    // The token/bearer env precedence is the one resolveRuntimeGoalToken uses (CTM_TOKEN first).
    const env = { ...process.env, CTM_TOKEN: 'runtime-bearer-under-test', CTM_API_BASE_URL: 'http://127.0.0.1:3458' };
    delete env.MEMDA_CTM_API_DISABLED;
    delete env.CTM_SESSION_MEMORY_API;
    result = await client.sourceCorpus({ ctmSessionId: 'sess-caller', draft: DRAFT }, { env });
  } finally {
    globalThis.fetch = savedFetch;
  }

  assert.equal(seen.length, 1, 'exactly one request');
  assert.equal(seen[0].url, 'http://127.0.0.1:3458/api/session/source-corpus');
  assert.equal(seen[0].options.method, 'POST');
  assert.equal(seen[0].options.headers.Authorization, 'Bearer runtime-bearer-under-test');
  assert.equal(seen[0].options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(seen[0].options.body), { ctm_session_id: 'sess-caller', draft: DRAFT });
  assert.equal(result.ok, true);
});

test('extractReplyText: a string, a text-block array, and an unreadable response', () => {
  // Every adapter normalises `content` to one string (llm/anthropic/parts/02-create-anthropic.js:281).
  assert.equal(extractReplyText({ content: '{"claims":[],"omitted":[]}' }), '{"claims":[],"omitted":[]}');
  // The raw block form is read too, text blocks only, joined with a newline.
  assert.equal(
    extractReplyText({ content: [{ type: 'text', text: '{"claims":' }, { type: 'text', text: '[]}' }] }),
    '{"claims":\n[]}',
  );
  assert.equal(
    extractReplyText({ content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }, { type: 'text', text: 'ok' }] }),
    'ok',
  );
  // Totally empty / malformed responses extract to '' -- an unreadable reply is a status, not a throw.
  for (const response of [undefined, null, {}, { content: null }, { content: 42 }, { content: [] }, { text: '' }]) {
    assert.equal(extractReplyText(response), '', JSON.stringify(response) || String(response));
  }
  // `text` is the other spelling and is read when `content` is absent.
  assert.equal(extractReplyText({ text: 'legacy' }), 'legacy');
});

// ---------------------------------------------------------------------------------------------
// The pure half: literal passages and literal judge output, no fixture DB, no clock, no network.
// ---------------------------------------------------------------------------------------------

const PURE_PASSAGES = [
  {
    id: 'F1',
    at: '2026-11-01T10:00:00Z',
    tool: 'Read src/limits.js',
    text: 'The default limit is 120 requests per minute.\nA burst of 200 is allowed for one minute.',
  },
  {
    id: 'F2',
    at: '2026-11-01T10:05:00Z',
    tool: 'Bash grep -c retries',
    text: 'Retries are capped at 3 per request.',
  },
];

function pureCorpus(overrides = {}) {
  return {
    session_id: 'sess-1',
    passages: PURE_PASSAGES,
    quantities: { draft: [], not_in_sources: [] },
    stats: { files: 2, bytes: 4096, authored_excluded: 1 },
    gaps: [],
    remote: [],
    ...overrides,
  };
}

/** One judge claim, in the shape the judge returns. */
function judgeClaim(overrides = {}) {
  return {
    text: 'Nobody has raised the request limit.',
    type: 'absence',
    sources_say: 'has_evidence',
    quote: 'The default limit is 120 requests per minute.',
    ...overrides,
  };
}

test('an absence claim whose has_evidence quote is in a passage is blocking and fails evidence.ok', () => {
  const evidence = composeEvidence({ judge: { claims: [judgeClaim()], omitted: [] }, corpus: pureCorpus(), disputed: null });

  assert.equal(evidence.status, 'ran');
  assert.equal(evidence.ok, false);
  assert.deepEqual(evidence.findings, [{
    code: 'absence_contradicted',
    severity: 'blocking',
    claim: 'Nobody has raised the request limit.',
    quote: 'The default limit is 120 requests per minute.',
    quote_verified: true,
    source: 'F1 (Read src/limits.js)',
    disputed: false,
  }]);
  // The notice is the disclosure the check puts first; it must name the count and never quote anything.
  const notice = evidenceNotice(evidence);
  assert.ok(notice.includes('1 finding(s)'), notice);
  assert.ok(!notice.includes('Nobody has raised the request limit.'), 'the notice never carries claim text');
  assert.ok(!notice.includes('120 requests per minute'), 'the notice never carries source text');
});

test('the same claim with a quote in no passage is advisory and leaves evidence.ok true', () => {
  const evidence = composeEvidence({
    judge: { claims: [judgeClaim({ quote: 'The limit is 500 requests per minute.' })], omitted: [] },
    corpus: pureCorpus(),
    disputed: null,
  });

  assert.equal(evidence.ok, true);
  assert.equal(evidence.findings.length, 1);
  assert.equal(evidence.findings[0].code, 'absence_unsupported');
  assert.equal(evidence.findings[0].severity, 'advisory');
  assert.equal(evidence.findings[0].quote_verified, false);
  assert.equal(evidence.findings[0].source, '');
});

test('the code table -- silent, states_absence, contradicted verified and unverified', () => {
  const rows = [
    // type absence + silent -> advisory absence_unsupported
    { input: judgeClaim({ sources_say: 'silent', quote: '' }), code: 'absence_unsupported', severity: 'advisory' },
    // type absence + states_absence -> a source that says so raises no finding at all
    { input: judgeClaim({ sources_say: 'states_absence' }), code: null, severity: null },
    // type contradicted with a verified quote -> blocking contradicted_by_source
    { input: judgeClaim({ type: 'contradicted' }), code: 'contradicted_by_source', severity: 'blocking' },
    // type contradicted with an unverified quote keeps its own advisory code
    {
      input: judgeClaim({ type: 'contradicted', quote: 'The limit is 500 requests per minute.' }),
      code: 'contradiction_unverified',
      severity: 'advisory',
    },
  ];

  for (const row of rows) {
    const evidence = composeEvidence({ judge: { claims: [row.input], omitted: [] }, corpus: pureCorpus(), disputed: null });
    if (row.code === null) {
      assert.deepEqual(evidence.findings, [], `${row.input.type}/${row.input.sources_say} raises no finding`);
      assert.equal(evidence.ok, true);
      continue;
    }
    assert.equal(evidence.findings.length, 1);
    assert.equal(evidence.findings[0].code, row.code);
    assert.equal(evidence.findings[0].severity, row.severity);
    // evidence.ok is false only for a BLOCKING finding, which is what the two advisory rows are not.
    assert.equal(evidence.ok, row.severity !== 'blocking');
  }
});

test('a disputed claim is matched on its normalised text and clears the blocking failure', () => {
  const judge = { claims: [judgeClaim()], omitted: [] };
  const disputed = [{ claim: '  NOBODY has   raised the request limit. ', reason: 'the 11-03 release notes raise it' }];

  const evidence = composeEvidence({ judge, corpus: pureCorpus(), disputed });
  assert.equal(evidence.findings[0].disputed, true);
  assert.equal(evidence.ok, true);
  assert.equal(normaliseClaim('  NOBODY has   raised the request limit. '), 'nobody has raised the request limit.');

  // A claim the caller did not name stays undisputed and keeps the failure.
  const other = composeEvidence({ judge, corpus: pureCorpus(), disputed: [{ claim: 'Something else entirely', reason: 'x'.repeat(30) }] });
  assert.equal(other.findings[0].disputed, false);
  assert.equal(other.ok, false);
});

test('unused_source_facts keeps only quotes code found and stops at 8', () => {
  const verifiedQuote = 'Retries are capped at 3 per request.';
  const omitted = [
    ...Array.from({ length: 10 }, () => ({ quote: verifiedQuote })),
    { quote: 'Retries are capped at 9 per request.' },
  ];

  const evidence = composeEvidence({ judge: { claims: [], omitted }, corpus: pureCorpus(), disputed: null });
  assert.equal(evidence.unused_source_facts.length, MAX_UNUSED_FACTS);
  for (const fact of evidence.unused_source_facts) {
    assert.equal(fact.quote, verifiedQuote);
    assert.equal(fact.source, 'F2 (Bash grep -c retries)');
  }
  // Only verified entries survive, and an unverified list never blocks anything.
  assert.equal(evidence.ok, true);
});

test('the corpus number check becomes advisory quantity_not_in_sources findings, disputed by number', () => {
  const view = pureCorpus({ quantities: { draft: ['120', '42'], not_in_sources: ['42'] } });
  const evidence = composeEvidence({ judge: { claims: [], omitted: [] }, corpus: view, disputed: null });

  assert.deepEqual(evidence.findings, [{
    code: 'quantity_not_in_sources',
    severity: 'advisory',
    claim: '42',
    quote: '',
    quote_verified: false,
    source: '',
    disputed: false,
  }]);
  assert.equal(evidence.ok, true);

  const disputed = composeEvidence({ judge: null, corpus: view, disputed: [{ claim: '42', reason: 'the count is in a source we did not fetch' }] });
  assert.equal(disputed.findings[0].disputed, true);
});

test('parseJudgeResult: the first "{" to the last "}", and null for anything it cannot read', () => {
  const parsed = parseJudgeResult('Sure, here it is:\n{"claims":[{"text":"a"}],"omitted":[{"quote":"q"}]}\nHope that helps!');
  assert.deepEqual(parsed, { claims: [{ text: 'a' }], omitted: [{ quote: 'q' }] });

  // A reply with no object, a truncated object, an empty string, a bare array and a bare null.
  for (const reply of ['no json here', '{"claims":[{"text":"a"', '', '[1,2]', 'null']) {
    assert.equal(parseJudgeResult(reply), null, reply);
  }
  // Missing arrays are read as empty, never as a thrown error.
  assert.deepEqual(parseJudgeResult('{"claims":"nope"}'), { claims: [], omitted: [] });
});

test('buildJudgePrompt: instruction first, then <SOURCES>, then <DRAFT>', () => {
  const prompt = buildJudgePrompt({ passages: PURE_PASSAGES, draft: 'The limit is 500.' });

  assert.ok(prompt.startsWith(JUDGE_INSTRUCTION), 'the instruction is first');
  const sourcesAt = prompt.indexOf('<SOURCES>');
  const draftAt = prompt.indexOf('<DRAFT>');
  assert.ok(sourcesAt > 0 && draftAt > sourcesAt, 'sources come before the draft');
  assert.ok(prompt.includes('[F1 (Read src/limits.js)]'), 'each passage carries its id and tool label');
  assert.ok(prompt.includes('The default limit is 120 requests per minute.'));
  assert.ok(prompt.endsWith('<DRAFT>\nThe limit is 500.\n</DRAFT>'));
  // verbatim: the JSON shape the judge must answer with, and the four Rules bullets.
  assert.ok(JUDGE_INSTRUCTION.includes('"omitted":[{"quote":"<verbatim source line, at most 200 characters>"}]}'));
  assert.ok(JUDGE_INSTRUCTION.includes('Rules:\n- "contradicted"'));
  assert.ok(JUDGE_INSTRUCTION.includes('- "omitted": up to 8 quantitative facts'));
});

test('verifyQuote: whitespace-normalised substring match; an empty quote is never verified', () => {
  assert.deepEqual(verifyQuote('The default limit is 120 requests per minute.', PURE_PASSAGES), { verified: true, source: 'F1 (Read src/limits.js)' });
  // Whitespace runs collapse on both sides, so a re-wrapped quote still matches.
  assert.deepEqual(verifyQuote('The   default limit\n is 120 requests per minute.', PURE_PASSAGES), { verified: true, source: 'F1 (Read src/limits.js)' });
  assert.deepEqual(verifyQuote('Retries are capped at 3 per request.', PURE_PASSAGES), { verified: true, source: 'F2 (Bash grep -c retries)' });
  for (const quote of ['', '   ', null, undefined, 'Retries are capped at 9 per request.']) {
    assert.deepEqual(verifyQuote(quote, PURE_PASSAGES), { verified: false, source: '' }, String(quote));
  }
});

test('evidenceNotice: silent when there is nothing to disclose, never silent on a self-reporting status', () => {
  const quiet = composeEvidence({ judge: { claims: [], omitted: [] }, corpus: pureCorpus(), disputed: null });
  assert.equal(evidenceNotice(quiet), '');

  for (const status of ['no_sources', 'corpus_unavailable', 'judge_unavailable', 'judge_timeout']) {
    const notice = evidenceNotice({ ...quiet, status });
    assert.ok(notice.length > 0, status);
    // None of these carries a blocking finding, so the holding sentence never rides them.
    assert.ok(!notice.includes(BLOCKING_SENTENCE), status);
  }
  // `off`/`skipped` are the caller's own choice and say nothing by themselves.
  assert.equal(evidenceNotice({ ...quiet, status: 'off' }), '');
  assert.equal(evidenceNotice({ ...quiet, status: 'skipped' }), '');
  // A malformed block is not a notice.
  assert.equal(evidenceNotice(null), '');
});

// =================================================================================================
// The `memda_writing_check` handler carries the deterministic revision diff. These handler-level tests live
// HERE, not in the unit file, because this file already requires ../memory/writing-check-run — adding
// that require to a unit test pulls packages/shared/github-paths.js over the test-reach hub ceiling (140). The
// pure diff/scope tests stay in tests/writing-check-list-verdict.test.js.
// =================================================================================================

// A 5-unit draft (greeting + intro + 3 numbered items). The comparison form strips the `N)` marker, so
// a renumber is not an edit; only item 1's added word reads as one.
const REV_BEFORE = [
  'Hi Robin Example,',
  'Here is the plan.',
  '1) Count the sample widgets.',
  '2) Wipe the display tray.',
  '3) Patch the shelf edge.',
].join('\n');
const REV_AFTER = [
  'Hi Robin Example,',
  'Here is the plan.',
  '1) Count the sample widgets today.',
  '2) Wipe the display tray.',
  '3) Patch the shelf edge.',
].join('\n');

test('feedback without previous_draft is refused with previous_draft_required', async () => {
  await assert.rejects(
    () => runWritingCheck({ draft: REV_BEFORE, feedback: 'make it shorter', evidence: false }),
    (error) => {
      assert.equal(error.code, 'previous_draft_required');
      assert.ok(error.message.includes('previous_draft'), error.message);
      return true;
    },
  );
});

test('a first-draft check has no revision key, and the revision key is purely additive', async () => {
  // The byte-identity this pins is the FLAG-OFF one -- with `MEMDA_REVISION_CHECK=0`
  // the revision block is unchanged. The flag-on behaviour (the two judge passes) is covered by
  // the tests below; the flag is set and restored in-test, never at module top.
  const run = await withFlag('MEMDA_REVISION_CHECK', '0', () => runWritingCheck({ draft: REV_AFTER, evidence: false }));
  assert.equal('revision' in run, false, 'a check without previous_draft carries no revision key');

  const withPrev = await withFlag('MEMDA_REVISION_CHECK', '0',
    () => runWritingCheck({ draft: REV_AFTER, previous_draft: REV_BEFORE, evidence: false }));
  assert.deepEqual(new Set(Object.keys(withPrev)), new Set([...Object.keys(run), 'revision']),
    'adding previous_draft adds the revision key and nothing else');
  const { revision, ...rest } = withPrev;
  assert.deepEqual(rest, run, 'every other field is what it was without previous_draft');

  // The diff the handler carries is exactly `diffRevision`'s answer, and the tests pin every
  // judge-fed field to its empty value (both statuses `off`).
  assert.equal(revision.units_before, 5);
  assert.equal(revision.units_after, 5);
  assert.deepEqual(
    {
      kept: revision.kept, edited: revision.edited, removed: revision.removed,
      added: revision.added, moved: revision.moved,
    },
    { kept: 4, edited: 1, removed: 0, added: 0, moved: 0 },
  );
  assert.deepEqual(revision.changes, [{ op: 'edited', before: 2, after: 2 }]);
  assert.equal(revision.scope_status, 'off');
  assert.equal(revision.claims_status, 'off');
  assert.equal(revision.feedback_verified, null);
  assert.deepEqual(revision.targets, []);
  assert.deepEqual(revision.global, []);
  assert.equal(revision.adds, 0);
  assert.deepEqual(revision.findings, []);
  assert.equal(revision.notice, '');
});

test('schema: the tool declares the previous_draft/feedback inputs and the optional revision output', () => {
  const schemas = require('../lib/mcp-writing-schemas');
  const tool = schemas.WRITING_TOOLS.find((entry) => entry.name === 'memda_writing_check');
  assert.equal(tool.inputSchema.properties.previous_draft.maxLength, 20000);
  assert.equal(tool.inputSchema.properties.feedback.maxLength, 4000);
  assert.equal(tool.inputSchema.required.includes('previous_draft'), false, 'the revision inputs are optional');
  assert.equal(tool.inputSchema.required.includes('feedback'), false);
  const revision = schemas.VOICE_CHECK_OUTPUT_SCHEMA.properties.revision;
  assert.ok(revision, 'the output schema carries the revision object');
  for (const key of ['units_before', 'units_after', 'kept', 'edited', 'removed', 'added', 'moved',
    'changes', 'scope_status', 'claims_status', 'feedback_verified', 'targets', 'global', 'adds',
    'findings', 'notice']) {
    assert.ok(revision.required.includes(key), `revision.required carries ${key}`);
  }
  assert.equal(schemas.VOICE_CHECK_OUTPUT_SCHEMA.required.includes('revision'), false,
    'revision stays optional: a first-draft check has no such key');
});

// =================================================================================================
// The scope and new-claim judges wired into `memda_writing_check`. Fake text only; every
// judge reply is a RECORDED string served through `deps.complete`, so no test in this section
// makes a model call, and every corpus read is a stub. The fixture is constructed as the
// writing-check-list-verdict.test.js fixture constructs it.
// =================================================================================================

// The draft, copied verbatim from the fixture: 13 units (greeting + intro + 8 items + 3 sign-off).
const T1_D1 = [
  'Hi Robin Example,',
  'Here is the plan for the sample widget shelf.',
  '1. Count the blue sample widgets.',
  '2. Wipe the display tray with a cloth.',
  '3. Patch the cracked shelf edge.',
  '4. Repaint the shelf in the agreed tone.',
  '5. Order the spare widget boxes.',
  '6. Check the widget manual.',
  '7. Confirm the delivery window with the courier.',
  '8. File the widget receipt after the audit.',
  'Thanks,',
  'Robin',
  'Sent from my phone',
].join('\n');

// First revision: item 6 moves to the top, item 1 is deleted and replaced by an unrelated new item, and items 2, 4
// and 5 are lightly edited. The counts are pinned (kept 9, edited 3, removed 1, added 1, moved 1).
const T1_D2 = [
  '6. Check the widget manual.',
  'Hi Robin Example,',
  'Here is the plan for the sample widget shelf.',
  'Swap the tray liner for the low-dust mat.',
  '2. Wipe the display tray with a dry cloth.',
  '3. Patch the cracked shelf edge.',
  '4. Repaint the shelf in the agreed warm tone.',
  '5. Order the spare widget boxes today.',
  '7. Confirm the delivery window with the courier.',
  '8. File the widget receipt after the audit.',
  'Thanks,',
  'Robin',
  'Sent from my phone',
].join('\n');

// Second revision: order restored, and only items 2, 4 and 5 are lightly edited (kept 10, edited 3).
const T1_D3 = [
  'Hi Robin Example,',
  'Here is the plan for the sample widget shelf.',
  '1. Count the blue sample widgets.',
  '2. Wipe the display tray with a dry cloth.',
  '3. Patch the cracked shelf edge.',
  '4. Repaint the shelf in the agreed warm tone.',
  '5. Order the spare widget boxes today.',
  '6. Check the widget manual.',
  '7. Confirm the delivery window with the courier.',
  '8. File the widget receipt after the audit.',
  'Thanks,',
  'Robin',
  'Sent from my phone',
].join('\n');

// The supplied feedback asks only for edits to named units, so the revision's unrequested changes --
// its removal and its move -- are the out-of-scope cases this fixture exercises.
const T1_FEEDBACK = 'Please reword the display tray line with a dry cloth, repaint the shelf in the '
  + 'warm tone, and order the spare widget boxes today.';
// The recorded scope reply carries an `edit` target for each unit the feedback named, plus one
// requested addition. The added unit is therefore IN scope; the unrequested removal and move are out
// of scope.
const T1_SCOPE_REPLY = JSON.stringify({
  targets: [
    { unit: 3, intent: 'edit', quote: 'display tray' },
    { unit: 5, intent: 'edit', quote: 'warm tone' },
    { unit: 6, intent: 'edit', quote: 'widget boxes today' },
  ],
  adds: 1,
  global: [],
});
// A synthetic claim reply covering the four after-units the diff changed (3 added, 4/6/7 edited): the
// invented unit is unsupported, the three edits are supported from the previous draft with quotes that
// really are in T1_D1.
const T1_CLAIM_REPLY = JSON.stringify({
  claims: [
    { unit: 3, text: 'Swap the tray liner for the low-dust mat.', supported: false, pool: 'none', quote: '' },
    { unit: 4, text: '2. Wipe the display tray with a dry cloth.', supported: true, pool: 'previous', quote: 'Wipe the display tray with a cloth.' },
    { unit: 6, text: '4. Repaint the shelf in the agreed warm tone.', supported: true, pool: 'previous', quote: 'Repaint the shelf in the agreed tone.' },
    { unit: 7, text: '5. Order the spare widget boxes today.', supported: true, pool: 'previous', quote: 'Order the spare widget boxes.' },
  ],
});

/**
 * A recording `deps` for the revision path: `calls.fetch` keeps every corpus-read request (so a test
 * can prove exactly one read, and what it carried), and `calls.complete` counts the judge calls. One
 * `complete` feeds all three passes -- the source contradiction judge and BOTH revision judges -- so it
 * must dispatch on the prompt.
 */
function revisionDeps({ corpus, complete, deadlineMs } = {}) {
  const calls = { fetch: [], complete: 0 };
  const deps = {
    fetchCorpus: async (args) => {
      calls.fetch.push(args);
      if (typeof corpus === 'function') return corpus(args);
      return corpus === undefined ? corpusReply() : corpus;
    },
    complete: async (prompt) => { calls.complete += 1; return complete ? complete(prompt) : JUDGE_EMPTY; },
  };
  if (deadlineMs !== undefined) deps.deadlineMs = deadlineMs;
  return { deps, calls };
}

/** A recorded judge: dispatch on the instruction the prompt carries, so one stub feeds all three passes. */
function recordedJudge({ scope, claim, contradiction = JUDGE_EMPTY } = {}) {
  return async (prompt) => {
    const text = String(prompt);
    if (text.includes('whether an OWNER')) return scope;
    if (text.includes('whether each NEW or CHANGED')) return claim;
    return contradiction;
  };
}

/**
 * The top-level `ok` a check gets with the revision judges OFF -- the voice verdict alone. Comparing
 * against it is how a test asserts "the revision did not change `ok`" without depending on whether
 * the fixture's own voice check happens to pass (the fixture trips `over_fact_budget`).
 */
async function voiceOk(args) {
  const { deps } = revisionDeps({ corpus: corpusReply({ passages: [] }) });
  const result = await withFlag('MEMDA_REVISION_CHECK', '0', () => runWritingCheck(args, deps));
  return result.ok;
}

test('the removed and moved units are out of scope (blocking); the invented unit is unsupported', async () => {
  const { deps } = revisionDeps({
    corpus: corpusReply({ owner_text_found: true }),
    complete: recordedJudge({ scope: T1_SCOPE_REPLY, claim: T1_CLAIM_REPLY }),
  });
  const result = await runWritingCheck({
    ...ARGS, draft: T1_D2, previous_draft: T1_D1, feedback: T1_FEEDBACK,
  }, deps);
  const r = result.revision;

  assert.equal(r.scope_status, 'ran');
  assert.equal(r.claims_status, 'ran');
  assert.equal(r.feedback_verified, true);
  assert.deepEqual(r.targets, [
    { unit: 3, intent: 'edit', quote: 'display tray' },
    { unit: 5, intent: 'edit', quote: 'warm tone' },
    { unit: 6, intent: 'edit', quote: 'widget boxes today' },
  ]);
  assert.equal(r.adds, 1);
  assert.deepEqual(r.global, []);

  // Two blocking out-of-scope findings: the removed unit (unrequested delete) and the moved unit.
  const scope = r.findings.filter((f) => f.code === 'revision_out_of_scope');
  assert.equal(scope.length, 2);
  const removed = scope.find((f) => f.unit_after === null);
  assert.equal(removed.unit_before, 2);
  assert.equal(removed.severity, 'blocking');
  assert.equal(removed.previous_text, '1. Count the blue sample widgets.');
  const moved = scope.find((f) => f.unit_before === 7);
  assert.equal(moved.unit_after, 0, 'the moved unit is item 6 (before-index 7), now at the top');
  assert.equal(moved.severity, 'blocking');
  assert.equal(moved.previous_text, '6. Check the widget manual.');
  for (const finding of scope) {
    assert.equal(finding.claim, finding.previous_text, 'the disputable text of a scope finding is its previous text');
    assert.equal(finding.disputed, false);
  }

  // One advisory claim finding: the added unit, whose content no premise states (the requested addition
  // is in scope, but the sentence the revisor wrote for it is invented).
  const claims = r.findings.filter((f) => f.code === 'claim_unsupported');
  assert.equal(claims.length, 1);
  assert.equal(claims[0].severity, 'advisory');
  assert.equal(claims[0].unit_after, 3);
  assert.equal(claims[0].claim, 'Swap the tray liner for the low-dust mat.');
  assert.equal(claims[0].quote_verified, false);

  assert.equal(result.ok, false, 'an undisputed blocking revision finding holds the whole check');
});

test('a revision that edits only the targeted units returns no findings', async () => {
  const claimReply = JSON.stringify({
    claims: [
      { unit: 3, text: '2. Wipe the display tray with a dry cloth.', supported: true, pool: 'previous', quote: 'Wipe the display tray with a cloth.' },
      { unit: 5, text: '4. Repaint the shelf in the agreed warm tone.', supported: true, pool: 'previous', quote: 'Repaint the shelf in the agreed tone.' },
      { unit: 6, text: '5. Order the spare widget boxes today.', supported: true, pool: 'previous', quote: 'Order the spare widget boxes.' },
    ],
  });
  const { deps } = revisionDeps({
    corpus: corpusReply({ owner_text_found: true }),
    complete: recordedJudge({ scope: T1_SCOPE_REPLY, claim: claimReply }),
  });
  const result = await runWritingCheck({
    ...ARGS, draft: T1_D3, previous_draft: T1_D1, feedback: T1_FEEDBACK,
  }, deps);
  assert.equal(result.revision.edited, 3);
  assert.deepEqual(result.revision.findings, []);
  assert.equal(result.revision.scope_status, 'ran');
  assert.equal(result.revision.claims_status, 'ran');
});

test('a move request and a global structure request both leave the move in scope', async () => {
  // The draft with item 6 moved to the top and NOTHING else changed -- a pure move.
  const before = T1_D1;
  const after = [T1_D1.split('\n')[7], ...T1_D1.split('\n').slice(0, 7), ...T1_D1.split('\n').slice(8)].join('\n');
  const feedback = 'put the most important point first';

  // The feedback names the moved unit (item 6, before-index 7) with a real quote -> `move` allows it.
  const moveReply = JSON.stringify({ targets: [{ unit: 7, intent: 'move', quote: 'most important point first' }], adds: 0, global: [] });
  let { deps } = revisionDeps({ corpus: corpusReply({ owner_text_found: true }), complete: recordedJudge({ scope: moveReply, claim: JUDGE_EMPTY }) });
  let result = await runWritingCheck({ ...ARGS, draft: after, previous_draft: before, feedback }, deps);
  assert.equal(result.revision.moved, 1);
  assert.deepEqual(result.revision.findings, []);
  assert.equal(result.revision.claims_status, 'no_changes', 'a pure move adds and edits nothing');
  assert.equal(result.ok, await voiceOk({ ...ARGS, draft: after, previous_draft: before, feedback }), 'the revision does not change `ok`');

  // A global `structure` request allows the move too.
  const globalReply = JSON.stringify({ targets: [], adds: 0, global: ['structure'] });
  ({ deps } = revisionDeps({ corpus: corpusReply({ owner_text_found: true }), complete: recordedJudge({ scope: globalReply, claim: JUDGE_EMPTY }) }));
  result = await runWritingCheck({ ...ARGS, draft: after, previous_draft: before, feedback: 'reorganise the whole thing' }, deps);
  assert.deepEqual(result.revision.findings, []);
  assert.deepEqual(result.revision.global, ['structure']);
  assert.equal(result.ok, await voiceOk({ ...ARGS, draft: after, previous_draft: before, feedback: 'reorganise the whole thing' }));
});

test('a judge that never answers times out -- the diff stays, no findings, a notice', async () => {
  const neverAnswers = () => new Promise(() => {});
  const { deps } = revisionDeps({
    corpus: corpusReply({ owner_text_found: true }),
    complete: neverAnswers,
    deadlineMs: 20,
  });
  const result = await runWritingCheck({
    ...ARGS, draft: T1_D2, previous_draft: T1_D1, feedback: T1_FEEDBACK,
  }, deps);
  const r = result.revision;
  assert.equal(r.scope_status, 'judge_timeout');
  assert.equal(r.claims_status, 'judge_timeout');
  assert.ok(Array.isArray(r.changes) && r.changes.length > 0, 'the deterministic diff is still reported');
  assert.deepEqual(r.findings, []);
  assert.ok(r.notice.length > 0, r.notice);
  assert.ok(r.notice.includes('scope pass ran out of time'), r.notice);
  assert.ok(r.notice.includes('claim pass ran out of time'), r.notice);
  assert.equal(result.ok, await voiceOk({ ...ARGS, draft: T1_D2, previous_draft: T1_D1, feedback: T1_FEEDBACK }),
    'a judge that did not run never changes `ok`');
});

test('a forged quote, an out-of-range unit and prose around the JSON are handled', () => {
  const feedback = 'update the display tray';
  const reply = (value) => JSON.stringify(value);

  // A quote not found in FEEDBACK is dropped, so a forged target never scopes.
  const forged = reply({ targets: [{ unit: 0, intent: 'edit', quote: 'not in the feedback at all' }], adds: 0, global: [] });
  assert.deepEqual(parseScope(forged, 3, feedback).targets, []);

  // A unit index outside [0, unitCount) is ignored.
  const outOfRange = reply({ targets: [{ unit: 9, intent: 'edit', quote: 'display tray' }], adds: 0, global: [] });
  assert.deepEqual(parseScope(outOfRange, 3, feedback).targets, []);

  // Prose around the JSON object is still parsed (first `{` to last `}`).
  const prose = `Sure! ${reply({ targets: [{ unit: 0, intent: 'edit', quote: 'display tray' }], adds: 0, global: [] })} hope that helps.`;
  assert.deepEqual(parseScope(prose, 3, feedback).targets, [{ unit: 0, intent: 'edit', quote: 'display tray' }]);

  // The claim parser drops a claim whose unit is out of range when the count is given.
  const claims = reply({ claims: [{ unit: 5, text: 'x', supported: false, pool: 'none', quote: '' }] });
  assert.deepEqual(parseClaims(claims, 3).claims, []);

  // End to end: the runner scopes only the verified, in-range targets, so the forged and out-of-range
  // entries drop out and the unrequested removed/moved units still raise blocking findings.
  return runWritingCheck({
    ...ARGS, draft: T1_D2, previous_draft: T1_D1, feedback: T1_FEEDBACK,
  }, revisionDeps({
    corpus: corpusReply({ owner_text_found: true }),
    complete: recordedJudge({
      scope: reply({ targets: [
        { unit: 3, intent: 'edit', quote: 'display tray' },
        { unit: 3, intent: 'edit', quote: 'a forged quote the feedback never wrote' },
        { unit: 99, intent: 'edit', quote: 'widget boxes today' },
        { unit: 5, intent: 'edit', quote: 'warm tone' },
        { unit: 6, intent: 'edit', quote: 'widget boxes today' },
      ], adds: 1, global: [] }),
      claim: JUDGE_EMPTY,
    }),
  }).deps).then((result) => {
    assert.deepEqual(result.revision.targets, [
      { unit: 3, intent: 'edit', quote: 'display tray' },
      { unit: 5, intent: 'edit', quote: 'warm tone' },
      { unit: 6, intent: 'edit', quote: 'widget boxes today' },
    ], 'the forged quote and the out-of-range unit are dropped');
    assert.equal(result.revision.findings.filter((f) => f.code === 'revision_out_of_scope').length, 2);
  });
});

test('a disputed finding is matched on its normalised claim and no longer fails ok', async () => {
  // Case 1: the `claim_unsupported` finding, named with different case and spacing (normalised match).
  const claimDeps = () => revisionDeps({
    corpus: corpusReply({ owner_text_found: true }),
    complete: recordedJudge({ scope: T1_SCOPE_REPLY, claim: T1_CLAIM_REPLY }),
  });
  const claimRun = await runWritingCheck({
    ...ARGS,
    draft: T1_D2,
    previous_draft: T1_D1,
    feedback: T1_FEEDBACK,
    disputed: [{ claim: 'swap  the TRAY liner for the low-dust mat.', reason: 'the owner supplied this in a later message.' }],
  }, claimDeps().deps);
  const claimFinding = claimRun.revision.findings.find((f) => f.code === 'claim_unsupported');
  assert.equal(claimFinding.disputed, true);
  // The two blocking scope findings were NOT disputed, so the check still fails.
  assert.equal(claimRun.revision.findings.filter((f) => f.code === 'revision_out_of_scope').every((f) => !f.disputed), true);
  assert.equal(claimRun.ok, false);

  // Case 2: a single blocking `revision_out_of_scope` finding, disputed by its previous text.
  const before = 'Alpha point.\nBeta point.';
  const after = 'Alpha point.';
  const scopeReply = JSON.stringify({ targets: [], adds: 0, global: [] });
  const depsFor = () => revisionDeps({
    corpus: corpusReply({ owner_text_found: true }),
    complete: recordedJudge({ scope: scopeReply, claim: JUDGE_EMPTY }),
  });
  const blocked = await runWritingCheck({ ...ARGS, draft: after, previous_draft: before, feedback: 'tidy this up a little' }, depsFor().deps);
  const blocking = blocked.revision.findings.find((f) => f.code === 'revision_out_of_scope');
  assert.equal(blocking.severity, 'blocking');
  assert.equal(blocking.claim, 'Beta point.');
  assert.equal(blocked.ok, false);

  const cleared = await runWritingCheck({
    ...ARGS,
    draft: after,
    previous_draft: before,
    feedback: 'tidy this up a little',
    disputed: [{ claim: 'Beta point.', reason: 'the owner asked me to drop that line.' }],
  }, depsFor().deps);
  assert.equal(cleared.revision.findings.find((f) => f.code === 'revision_out_of_scope').disputed, true);
  assert.equal(cleared.ok, true, 'a disputed blocking finding no longer holds the check');
});

test('the source, scope and claim judges run concurrently (no timed assertion)', async () => {
  // Every judge blocks until all THREE have been entered, so a sequential runner deadlocks and times
  // out; the assertion is on the entered count and the statuses, never on elapsed time.
  let started = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const dispatch = recordedJudge({ scope: T1_SCOPE_REPLY, claim: T1_CLAIM_REPLY });
  const complete = async (prompt) => {
    started += 1;
    if (started >= 3) release();
    await gate;
    return dispatch(prompt);
  };
  const { deps } = revisionDeps({ corpus: corpusReply({ owner_text_found: true }), complete, deadlineMs: 2000 });
  const result = await runWritingCheck({
    ...ARGS, draft: T1_D2, previous_draft: T1_D1, feedback: T1_FEEDBACK,
  }, deps);
  assert.equal(started, 3, 'all three judges were entered');
  assert.equal(result.evidence.status, 'ran');
  assert.equal(result.revision.scope_status, 'ran');
  assert.equal(result.revision.claims_status, 'ran');
});

test('MEMDA_REVISION_CHECK=0 carries the counts only, both statuses off, no judge call', async () => {
  const { deps, calls } = revisionDeps({
    corpus: corpusReply({ passages: [] }),
    complete: recordedJudge({ scope: T1_SCOPE_REPLY, claim: T1_CLAIM_REPLY }),
  });
  const result = await withFlag('MEMDA_REVISION_CHECK', '0',
    () => runWritingCheck({ ...ARGS, draft: T1_D2, previous_draft: T1_D1, feedback: T1_FEEDBACK }, deps));
  const r = result.revision;
  assert.deepEqual(
    { kept: r.kept, edited: r.edited, removed: r.removed, added: r.added, moved: r.moved },
    { kept: 9, edited: 3, removed: 1, added: 1, moved: 1 },
  );
  assert.ok(r.changes.length > 0);
  assert.equal(r.scope_status, 'off');
  assert.equal(r.claims_status, 'off');
  assert.deepEqual(r.findings, []);
  assert.equal(calls.complete, 0, 'no judge is called with the flag off');
  assert.equal(calls.fetch.length, 1, 'the source check still reads the corpus once');
  assert.equal('owner_turns' in calls.fetch[0], false, 'a flag-off request body is byte-identical to today');
  assert.equal('owner_verify_text' in calls.fetch[0], false);
});

test('normalised-identical drafts keep every unit and make no judge call at all', async () => {
  // "A `previous_draft` equal to `draft` after normalisation returns `revision` with every unit
  // kept and no judge call." Feedback is beside the point -- nothing changed, so nothing is judged. The
  // renumbered copy is normalised equal to its previous draft (list markers are stripped for comparison),
  // so it exercises the same path as a literally identical one.
  const renumbered = T1_D1.replace(/^(\d+)\./gm, (m, n) => `${Number(n) + 10}.`);
  for (const draft of [T1_D1, renumbered]) {
    // The stub REDDENS on either revision instruction (rather than merely counting calls) and keeps
    // answering the source contradiction judge, which still runs beside the revision pass.
    const revisionCalls = [];
    const complete = async (prompt) => {
      const text = String(prompt);
      if (text.includes('whether an OWNER') || text.includes('whether each NEW or CHANGED')) {
        revisionCalls.push(text.includes('whether an OWNER') ? 'scope' : 'claim');
        throw new Error('no judge call is expected for a normalised-identical draft');
      }
      return JUDGE_EMPTY;
    };
    const { deps, calls } = revisionDeps({ corpus: corpusReply({ owner_text_found: true }), complete });
    const result = await runWritingCheck({ ...ARGS, draft, previous_draft: T1_D1, feedback: T1_FEEDBACK }, deps);
    const r = result.revision;
    assert.deepEqual(r.changes, [], 'renumbering or respacing alone is no change at all');
    assert.deepEqual(
      { kept: r.kept, edited: r.edited, removed: r.removed, added: r.added, moved: r.moved },
      { kept: 13, edited: 0, removed: 0, added: 0, moved: 0 },
    );
    assert.equal(r.scope_status, 'no_changes');
    assert.equal(r.claims_status, 'no_changes');
    assert.deepEqual(r.findings, []);
    assert.equal(r.notice, '');
    assert.deepEqual(revisionCalls, [], 'neither revision judge is called');
    assert.equal(calls.fetch.length, 1, 'the one shared corpus fetch still happens for the source pass');
    assert.equal(calls.fetch[0].ownerTurns, true);
    assert.equal(result.ok, await voiceOk({ ...ARGS, draft, previous_draft: T1_D1, feedback: T1_FEEDBACK }),
      'a no-op revision never changes `ok`');
  }
});

test('one shared corpus fetch carries owner_turns/owner_verify_text; feedback_verified follows owner_text_found', async () => {
  // owner_text_found true -> feedback_verified true.
  let { deps, calls } = revisionDeps({
    corpus: corpusReply({ owner_passages: [{ id: 'O1', text: 'we have two systems', ts: 1 }], owner_text_found: true }),
    complete: recordedJudge({ scope: T1_SCOPE_REPLY, claim: T1_CLAIM_REPLY }),
  });
  let result = await runWritingCheck({ ...ARGS, draft: T1_D2, previous_draft: T1_D1, feedback: T1_FEEDBACK }, deps);
  assert.equal(calls.fetch.length, 1, 'exactly ONE corpus fetch is shared by both checks');
  assert.equal(calls.fetch[0].ownerTurns, true);
  assert.equal(calls.fetch[0].ownerVerifyText, T1_FEEDBACK);
  assert.equal(result.revision.feedback_verified, true);

  // owner_text_found false -> feedback_verified false, and every scope finding is demoted to advisory.
  ({ deps } = revisionDeps({
    corpus: corpusReply({ owner_text_found: false }),
    complete: recordedJudge({ scope: T1_SCOPE_REPLY, claim: T1_CLAIM_REPLY }),
  }));
  result = await runWritingCheck({ ...ARGS, draft: T1_D2, previous_draft: T1_D1, feedback: T1_FEEDBACK }, deps);
  assert.equal(result.revision.feedback_verified, false);
  const scope = result.revision.findings.filter((f) => f.code === 'revision_out_of_scope');
  assert.equal(scope.length, 2);
  assert.equal(scope.every((f) => f.severity === 'advisory'), true);
  assert.equal(result.revision.findings.some((f) => f.severity === 'blocking'), false);
  assert.equal(result.ok, await voiceOk({ ...ARGS, draft: T1_D2, previous_draft: T1_D1, feedback: T1_FEEDBACK }),
    'a demoted finding no longer holds the check');

  // owner_text_found missing -> feedback_verified null (the question was never answered).
  ({ deps } = revisionDeps({
    corpus: corpusReply(),
    complete: recordedJudge({ scope: T1_SCOPE_REPLY, claim: T1_CLAIM_REPLY }),
  }));
  result = await runWritingCheck({ ...ARGS, draft: T1_D2, previous_draft: T1_D1, feedback: T1_FEEDBACK }, deps);
  assert.equal(result.revision.feedback_verified, null);
});

test('a fact the feedback states clears from the owner pool; a quote in no pool does not', async () => {
  const before = 'Alpha point.';
  const after = 'Alpha point.\nWe have two systems.';
  const feedback = 'we have two systems';
  const scopeReply = JSON.stringify({ targets: [], adds: 1, global: [] });
  const supporter = JSON.stringify({
    claims: [{ unit: 1, text: 'We have two systems.', supported: true, pool: 'owner', quote: 'we have two systems' }],
  });
  const forger = JSON.stringify({
    claims: [{ unit: 1, text: 'We have two systems.', supported: true, pool: 'owner', quote: 'a fact no premise states' }],
  });

  let { deps } = revisionDeps({ corpus: corpusReply({ owner_text_found: true }), complete: recordedJudge({ scope: scopeReply, claim: supporter }) });
  let result = await runWritingCheck({ ...ARGS, draft: after, previous_draft: before, feedback }, deps);
  assert.deepEqual(result.revision.findings, [], 'the added unit is supported from the owner pool');
  assert.equal(result.revision.adds, 1);

  ({ deps } = revisionDeps({ corpus: corpusReply({ owner_text_found: true }), complete: recordedJudge({ scope: scopeReply, claim: forger }) }));
  result = await runWritingCheck({ ...ARGS, draft: after, previous_draft: before, feedback }, deps);
  assert.equal(result.revision.findings.length, 1);
  assert.equal(result.revision.findings[0].code, 'claim_unsupported');
  assert.equal(result.revision.findings[0].quote_verified, false, 'a quote in no pool never verifies');
});

test('(unlisted shapes): parser edges and a claim that names pool `source`', async () => {
  // A reply that is not a JSON object is unreadable, not a throw.
  assert.equal(parseScope('[]', 3, 'x'), null);
  assert.equal(parseScope('no object here', 3, 'x'), null);
  assert.equal(parseClaims('nope'), null);
  // An unknown intent is dropped; a duplicate target on the same unit is kept once per entry.
  const mixed = JSON.stringify({ targets: [
    { unit: 0, intent: 'rewrite', quote: 'alpha' },
    { unit: 0, intent: 'edit', quote: 'alpha' },
  ], adds: 0, global: [] });
  assert.deepEqual(parseScope(mixed, 3, 'alpha beta').targets, [{ unit: 0, intent: 'edit', quote: 'alpha' }]);
  // parseClaims keeps every entry verbatim when no count is given (the runner filters by pool).
  const noCount = parseClaims(JSON.stringify({ claims: [
    { unit: 9, text: 'x', supported: true, pool: 'source', quote: 'q' },
    { text: 'no unit' },
  ] }));
  assert.equal(noCount.claims.length, 2);
  assert.equal(noCount.claims[0].unit, 9);

  // End to end: an added unit supported from a SOURCE passage is cleared; a claim naming `none` is not.
  const passage = { id: 'F2', at: '2026-11-02T10:00:00Z', tool: 'Read notes.md', text: 'The service exposes two APIs.' };
  const before = 'Alpha point.';
  const after = 'Alpha point.\nThe service exposes two APIs.';
  const feedback = 'add the API detail';
  const scopeReply = JSON.stringify({ targets: [], adds: 1, global: [] });
  const sourceSupported = JSON.stringify({
    claims: [{ unit: 1, text: 'The service exposes two APIs.', supported: true, pool: 'source', quote: 'The service exposes two APIs.' }],
  });
  let { deps } = revisionDeps({
    corpus: corpusReply({ passages: [passage], owner_text_found: true }),
    complete: recordedJudge({ scope: scopeReply, claim: sourceSupported }),
  });
  let result = await runWritingCheck({ ...ARGS, draft: after, previous_draft: before, feedback }, deps);
  assert.deepEqual(result.revision.findings, []);

  const noneClaim = JSON.stringify({
    claims: [{ unit: 1, text: 'The service exposes two APIs.', supported: true, pool: 'none', quote: 'The service exposes two APIs.' }],
  });
  ({ deps } = revisionDeps({
    corpus: corpusReply({ passages: [passage], owner_text_found: true }),
    complete: recordedJudge({ scope: scopeReply, claim: noneClaim }),
  }));
  result = await runWritingCheck({ ...ARGS, draft: after, previous_draft: before, feedback }, deps);
  assert.equal(result.revision.findings.length, 1, 'a `none` pool never verifies, even with a quoted sentence');
  assert.equal(result.revision.findings[0].claim, 'The service exposes two APIs.');
});

test('both judge instructions are pinned by sha256 to the expected bytes', () => {
  const crypto = require('node:crypto');
  const { REVISION_SCOPE_INSTRUCTION, NEW_CLAIM_INSTRUCTION } = require('../lib/revision-judge');
  const sha = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');
  assert.equal(sha(REVISION_SCOPE_INSTRUCTION), '0b8172790baed65f9167a2b53b6e443799c8fc1e57f2db4214301428d86a1b3c');
  assert.equal(sha(NEW_CLAIM_INSTRUCTION), '0f113dfaa5c7a96a194d946e1747bba064d8d526bb4918eaae9b6c2a8ecc5fe8');
});
