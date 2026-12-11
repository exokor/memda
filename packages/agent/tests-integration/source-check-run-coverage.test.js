'use strict';

// Coverage cases moved verbatim out of tests-integration/source-check-run.test.js, whose own
// line budget went over 1500 (its header notes earlier moves of the same kind). They assert that a
// corpus gap and a remote member reach evidence.coverage.gaps and the evidence notice, over the same
// public surface (`runWritingCheck`, `composeEvidence`, `evidenceNotice`) and with the same fixtures
// copied here. Every corpus read and judge call is an injected stub: no test here makes a network or
// model call.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { runWritingCheck } = require('../memory/writing-check-run');
// Registers the writing pack `runWritingCheck` resolves through `usePack`: writing-pack.js hands its
// helpers over at load, so this require is the test's dependency on it (the same side effect the
// moved-from file gets from its own writing-pack import).
require('../memory/writing-pack');
const { composeEvidence, evidenceNotice } = require('../lib/source-check');
// The shared label policy's own id predicate, so a remote-member
// gap's prose is asserted to carry a NAME and never an id.
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');

const DRAFT = 'The rollout finished: p95 went from 800 ms to 120 ms, and nobody has raised the request '
  + 'limit since.\n\nWe keep the weekly check-in and move the rest to the shared channel.';
// `parent_agent_session_id` is the caller identity the source comparison is scoped to: the
// same key the MCP caller door injects, which lib/agent-memory-tools.js:508 reads first.
const ARGS = { draft: DRAFT, genre: 'evaluation', surface: 'doc', parent_agent_session_id: 'sess-caller' };

const PASSAGE = {
  id: 'F1',
  at: '2026-11-01T10:00:00Z',
  tool: 'Read src/limits.js',
  text: 'The default limit is 120 requests per minute.',
};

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

test('a corpus gap and a remote member are gaps in evidence.coverage and in the notice', async () => {
  const deps = recordingDeps({
    fetchCorpus: async () => corpusReply({
      gaps: [{ code: 'truncated_bytes', detail: 'the scan stopped at the byte bound' }],
      // The route spells the remote member camelCase; this is the shape CTM actually answers with.
      remote: [{ ctmSessionId: 'sess-remote', machineId: 'laptop-2' }],
    }),
  });
  const result = await runWritingCheck(ARGS, deps.deps);

  const codes = result.evidence.coverage.gaps.map((gap) => gap.code);
  assert.deepEqual(codes, ['truncated_bytes', 'machine_not_searched']);
  assert.equal(result.evidence.coverage.complete, false);
  assert.ok(result.evidence.coverage.gaps[1].detail.includes('sess-remote'), result.evidence.coverage.gaps[1].detail);
  // The fixture member carries NO name (only `machineId: 'laptop-2'`),
  // so the lib names it through the shared ladder — a REFERENCE with no derivable name reads "another
  // machine", never the raw id and never the row word "Unnamed machine".
  assert.ok(result.evidence.coverage.gaps[1].detail.includes('another machine'), result.evidence.coverage.gaps[1].detail);
  assert.equal(result.evidence.coverage.gaps[1].detail.includes('laptop-2'), false, result.evidence.coverage.gaps[1].detail);
  assert.equal(looksLikeMachineId(result.evidence.coverage.gaps[1].detail), false, result.evidence.coverage.gaps[1].detail);
  assert.ok(result.evidence_notice.includes('truncated_bytes'), result.evidence_notice);
  assert.ok(result.evidence_notice.includes('machine_not_searched'), result.evidence_notice);
  assert.equal(Object.keys(result)[0], 'evidence_notice');
});

test('corpus gaps keep their codes, unknown codes are dropped, and each remote member is a gap', () => {
  const view = pureCorpus({
    gaps: [
      { code: 'truncated_bytes', detail: 'the scan stopped at the byte bound' },
      { code: 'source_unavailable', detail: 'one transcript could not be opened' },
      { code: 'not_a_real_gap_code', detail: 'invented by a caller' },
    ],
    // Both spellings: the route answers camelCase, and a snake_case client must read identically.
    remote: [
      { ctmSessionId: 'sess-remote', machineId: 'laptop-2' },
      { ctm_session_id: 'sess-old', machine_id: 'laptop-3' },
    ],
  });

  const evidence = composeEvidence({ judge: { claims: [], omitted: [] }, corpus: view, disputed: null });

  assert.equal(evidence.coverage.shape, 'composite');
  assert.deepEqual(evidence.coverage.anchor, { kind: 'source_corpus', id: 'sess-1' });
  assert.deepEqual(evidence.coverage.fetched, { count: 2 });
  assert.equal(evidence.coverage.complete, false);
  assert.deepEqual(evidence.coverage.gaps.map((gap) => gap.code), [
    'truncated_bytes', 'source_unavailable', 'machine_not_searched', 'machine_not_searched',
  ]);
  assert.ok(evidence.coverage.gaps[2].detail.includes('sess-remote'), evidence.coverage.gaps[2].detail);
  // Both members carry no name at all (only `machineId: 'laptop-2'` /
  // `machine_id: 'laptop-3'`), so each is a nameless REFERENCE and reads "another machine" — the raw id
  // stays out of the prose, and the row word "Unnamed machine" is not used for a reference.
  assert.ok(evidence.coverage.gaps[2].detail.includes('another machine'), evidence.coverage.gaps[2].detail);
  assert.equal(evidence.coverage.gaps[2].detail.includes('laptop-2'), false, evidence.coverage.gaps[2].detail);
  assert.equal(looksLikeMachineId(evidence.coverage.gaps[2].detail), false, evidence.coverage.gaps[2].detail);
  assert.ok(evidence.coverage.gaps[3].detail.includes('sess-old'), evidence.coverage.gaps[3].detail);
  assert.ok(evidence.coverage.gaps[3].detail.includes('another machine'), evidence.coverage.gaps[3].detail);
  assert.equal(evidence.coverage.gaps[3].detail.includes('laptop-3'), false, evidence.coverage.gaps[3].detail);
  assert.equal(looksLikeMachineId(evidence.coverage.gaps[3].detail), false, evidence.coverage.gaps[3].detail);
  assert.equal(evidence.coverage.gaps.every((gap) => gap.next === null), true);

  const notice = evidenceNotice(evidence);
  assert.ok(notice.includes('truncated_bytes, source_unavailable, machine_not_searched, machine_not_searched'), notice);
});
