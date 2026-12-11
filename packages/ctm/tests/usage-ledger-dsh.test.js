'use strict';

// Usage-ledger parser tests: the dsh usage-file parser is PURE -- it takes one already-parsed JSON
// object per line and returns facts -- so its whole contract is testable here, with no fs, no DB and
// no real transcript. The records below are synthetic: no real session ids, models or paths.
//
// The malformed-line half of the contract is split on purpose:
//   * the JSON.parse failure and the `skipped_lines` COUNT belong to the read loop
//     (lib/usage-ledger/ingest.js), which owns the bytes, so they are asserted on a real file
//     in tests-integration/usage-ledger-dsh.test.js;
//   * what THIS file proves is the parser half of the same rule -- a line that carries no
//     object yields no call and does not stop the pass.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  createDshFileParser,
  dshFileSessionId,
  callKeyFor,
  DSH_USAGE_DIR_NAME,
} = require('../lib/usage-ledger/dsh-parse');
const { fileProvider, PARSER_VERSION } = require('../lib/usage-ledger/ingest');

// One line of the FROZEN proxy contract (lib/acp/dsh-usage-log.js): exactly these seven keys.
function usageLine(over = {}) {
  return {
    ts: '2026-10-30T12:00:00.000Z',
    requestId: 'req-1',
    model: 'deepseek-v4p1-flash',
    input_tokens: 11,
    output_tokens: 7,
    cache_read_input_tokens: 3,
    cache_creation_input_tokens: 5,
    ...over,
  };
}

// Feeds records through a fresh parser (line offsets are the byte offsets the scanner reports).
function run(records, options) {
  const parser = createDshFileParser(options);
  let offset = 0;
  for (const record of records) { parser.line(record, offset); offset += 1; }
  return parser.drain();
}

test('AC-9c-2a: the four token counts, the model, the ts and the requestId land on one call row', () => {
  const { calls } = run([usageLine()], { sessionId: 'ctm-1' });
  assert.equal(calls.length, 1);
  const call = calls[0];
  // Identity: the contract says `requestId` IS the call's identity.
  assert.equal(call.call_key, 'dsh:req-1');
  assert.equal(call.request_id, 'req-1');
  assert.equal(call.provider, 'dsh');
  // The session is the FILE (its name), handed in by the reader -- never a line field.
  assert.equal(call.session_id, 'ctm-1');
  // '' is the session's MAIN agent, the same spelling claude-parse.js uses for a root transcript;
  // dsh has no subagents, and no prompt is derivable from a spend row.
  assert.equal(call.agent_id, '');
  assert.equal(call.prompt_id, null);
  assert.equal(call.model, 'deepseek-v4p1-flash');
  assert.equal(call.ts, Date.parse('2026-10-30T12:00:00.000Z'));
  assert.equal(call.input, 11);
  assert.equal(call.output, 7);
  assert.equal(call.cache_read, 3);
  assert.equal(call.cache_write_5m, 5);
  // The contract carries ONE cache-creation count, and `input_tokens` is already the UNCACHED
  // input (the Anthropic-shaped Messages API dsh speaks), so nothing is subtracted or split.
  assert.equal(call.cache_write_1h, 0);
  assert.equal(call.reasoning, 0);
  // The proxy writes the row when the request COMPLETED: the counts are final, not a lower bound.
  assert.equal(call.output_final, 1);
  assert.equal(call.basis, 'record');
  assert.equal(call.line_offset, 0);
});

test('AC-9c-2b: a line that carries no object yields no call and does not stop the pass', () => {
  const { calls } = run([
    null,
    undefined,
    '{"not":"an object"}',
    42,
    ['an', 'array'],
    usageLine({ requestId: 'req-good' }),
  ], { sessionId: 'ctm-1' });
  assert.equal(calls.length, 1, 'only the object line is a call');
  assert.equal(calls[0].call_key, 'dsh:req-good');
});

test('AC-9c-2c: the same requestId twice is ONE call (the id is the identity)', () => {
  const { calls } = run([
    usageLine({ requestId: 'req-dup', output_tokens: 5 }),
    // A re-delivered line (the proxy restarted mid-append, the file was copied): same id, same
    // request. It must not become a second row the store would then have to collapse.
    usageLine({ requestId: 'req-dup', output_tokens: 5 }),
  ], { sessionId: 'ctm-1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].call_key, 'dsh:req-dup');
});

test('AC-9c-2d: a duplicate collapses WITHIN a drain; the store key is the durable identity across slices', () => {
  const parser = createDshFileParser({ sessionId: 'ctm-1' });
  parser.line(usageLine({ requestId: 'req-a' }), 0);
  const first = parser.drain();
  assert.equal(first.calls.length, 1);
  // A second slice re-reading the same bytes (a torn tail re-read from the checkpoint) emits the
  // row again -- deliberately: the parse is pure, and `call_key` is what makes the upsert idempotent
  // (`ON CONFLICT(call_key)`), so the ledger still holds one call.
  parser.line(usageLine({ requestId: 'req-a' }), 0);
  parser.line(usageLine({ requestId: 'req-a' }), 0);
  const second = parser.drain();
  assert.equal(second.calls.length, 1, 'dedup is per drain; the store owns durability');
  assert.equal(second.calls[0].call_key, first.calls[0].call_key);
});

test('AC-9c-2e: a line with no requestId is keyed by its line offset, and missing counts read as 0', () => {
  const { calls } = run([
    { ts: '2026-10-30T12:00:01.000Z', model: 'deepseek-v4p1-flash', input_tokens: 4 },
    { ts: '2026-10-30T12:00:02.000Z', model: '', input_tokens: -3, output_tokens: 'x', cache_read_input_tokens: null, cache_creation_input_tokens: 2.6 },
  ], { sessionId: 'ctm-1' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].call_key, 'dsh:line:0');
  assert.equal(calls[0].request_id, null);
  assert.equal(calls[0].output, 0, 'an absent count is 0, never NaN');
  assert.equal(calls[1].call_key, 'dsh:line:1');
  assert.equal(calls[1].input, 0, 'a negative count is 0 -- the column is a NOT NULL integer');
  assert.equal(calls[1].output, 0, 'a non-numeric count is 0');
  assert.equal(calls[1].cache_read, 0);
  assert.equal(calls[1].cache_write_5m, 3, 'a fractional count is rounded');
  assert.equal(calls[1].model, null, 'an empty model is unknown, not an empty string');
});

test('AC-9c-2f: a dsh pass derives no prompt, spawn, delegation, attempt or agent fact', () => {
  const drained = run([usageLine(), usageLine({ requestId: 'req-2' })], { sessionId: 'ctm-1' });
  for (const field of ['prompts', 'aliases', 'spawns', 'delegations', 'attempts', 'agents']) {
    assert.deepEqual(drained[field], [], `${field} is empty: a usage file states spend only`);
  }
  assert.equal(drained.reported, null);
  // The checkpoint state is carried through unchanged: this parser derives nothing across lines.
  const state = { marker: 'kept' };
  assert.deepEqual(run([usageLine()], { sessionId: 'ctm-1', state }).state, state);
});

test('AC-9c-2g: the file name IS the CTM session id, and only a dsh-usage/*.jsonl is a dsh source', () => {
  assert.equal(dshFileSessionId('/data/dsh-usage/ctm-abc.jsonl'), 'ctm-abc');
  assert.equal(dshFileSessionId('/data/dsh-usage/nested/ctm-abc.jsonl'), 'ctm-abc');
  assert.equal(dshFileSessionId('/data/dsh-usage/ctm-abc.jsonl.bak'), null);
  assert.equal(dshFileSessionId(''), null);
  assert.equal(DSH_USAGE_DIR_NAME, 'dsh-usage');
  assert.equal(callKeyFor('req-9', 3), 'dsh:req-9');
  assert.equal(callKeyFor(9, 3), 'dsh:9', 'a numeric id still names the call');
  assert.equal(callKeyFor(null, 3), 'dsh:line:3');
  assert.equal(callKeyFor('', 3), 'dsh:line:3');

  // The provider decision is the PARENT DIRECTORY, and it is taken before the Claude identity: a
  // dsh file is `<session-id>.jsonl`, which claudeFileIdentity would otherwise accept as a root
  // transcript. The CTM-owned TRANSCRIPT directory is deliberately NOT a dsh source.
  assert.equal(fileProvider('/data/dsh-usage/ctm-abc.jsonl'), 'dsh');
  assert.equal(fileProvider('/data/codex/sessions/rollout-2026-10-30-x.jsonl'), 'codex');
  assert.equal(fileProvider('/data/projects/-Users-me/11111111-2222-3333-4444-555555555555.jsonl'), 'claude');
  assert.notEqual(fileProvider('/data/dsh-transcripts/acp-abc.jsonl'), 'dsh');
  assert.equal(fileProvider('/data/dsh-usage/ctm-abc.json'), null, 'only *.jsonl is a usage file');
  assert.equal(PARSER_VERSION >= 8, true, 'the dsh provider arrived at parser version 8');
});
