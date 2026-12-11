'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  scanToolCallText,
  baselineOpenCalls,
  CODEX_TOOL_CALL_MAX_MS,
} = require('../lib/codex-rollout-tool-calls');

const FIXTURE = path.join(__dirname, 'fixtures', 'codex-rollout-tool-calls.jsonl');
const fixtureText = fs.readFileSync(FIXTURE, 'utf8');

const OPEN_TYPES = new Set(['function_call', 'custom_tool_call', 'local_shell_call']);
const CLOSE_TYPES = new Set(['function_call_output', 'custom_tool_call_output', 'local_shell_call_output']);

// Independent count derived from the fixture text: parse every line here, then
// compare to what the scanner reports.
function expectedFromFixture(text) {
  const expected = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; } /* expected: trailing partial line */
    const p = rec && rec.payload;
    if (!p || typeof p !== 'object') continue;
    if (rec.type === 'response_item' && typeof p.call_id === 'string' && p.call_id.length > 0) {
      if (OPEN_TYPES.has(p.type)) expected.push({ op: 'tool-open', callId: p.call_id });
      else if (CLOSE_TYPES.has(p.type)) expected.push({ op: 'tool-close', callId: p.call_id });
    } else if (rec.type === 'event_msg' && (p.type === 'task_started' || p.type === 'task_complete')) {
      expected.push({ op: p.type === 'task_started' ? 'turn-start' : 'turn-end' });
    }
  }
  return expected;
}

test('fixture yields ordered tool ops with matching callIds', () => {
  const ops = scanToolCallText(fixtureText);
  const expected = expectedFromFixture(fixtureText);

  assert.ok(expected.length > 0, 'fixture must contain tool-call records');
  assert.equal(ops.length, expected.length);

  for (let i = 0; i < expected.length; i++) {
    assert.equal(ops[i].op, expected[i].op, `op ${i} kind`);
    if (expected[i].callId) assert.equal(ops[i].callId, expected[i].callId, `op ${i} callId`);
    assert.ok(Number.isFinite(ops[i].at) && ops[i].at > 0, `op ${i} at`);
  }

  // Independent structural assertions on top of the derived counts.
  const opens = ops.filter((o) => o.op === 'tool-open');
  const closes = ops.filter((o) => o.op === 'tool-close');
  const openIds = new Set(opens.map((o) => o.callId));
  const closeIds = new Set(closes.map((o) => o.callId));

  assert.ok(opens.length > 0 && closes.length > 0);
  assert.ok(opens.length > closes.length, 'fixture ends with an unmatched open');
  for (const id of closeIds) assert.ok(openIds.has(id), `close ${id} has a matching open`);
  assert.ok(opens.every((o) => typeof o.name === 'string' && o.name.length > 0));

  const mcp = opens.find((o) => o.name === 'memda_landing_wait');
  assert.ok(mcp, 'the MCP call name is memda_landing_wait');
  assert.ok(openIds.has(mcp.callId));

  // File order: each open precedes its own close.
  const index = new Map();
  ops.forEach((o, i) => { if (!index.has(o.callId)) index.set(o.callId, []); index.get(o.callId).push({ i, op: o.op }); });
  for (const [, events] of index) {
    if (events.length === 2) assert.ok(events[0].op === 'tool-open' && events[1].op === 'tool-close');
  }
});

test('name is truncated to 64 chars and falls back to payload.type', () => {
  const long = 'x'.repeat(80);
  const text = [
    JSON.stringify({ timestamp: '2026-11-04T00:00:00.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: long } }),
    JSON.stringify({ timestamp: '2026-11-04T00:00:01.000Z', type: 'response_item', payload: { type: 'local_shell_call', call_id: 'c2' } }),
  ].join('\n');
  const ops = scanToolCallText(text);
  assert.equal(ops[0].name, long.slice(0, 64));
  assert.equal(ops[1].name, 'local_shell_call');
});

test('partial trailing line and non-JSON line produce no op and do not throw', () => {
  const text = [
    JSON.stringify({ timestamp: '2026-11-04T00:00:00.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'memda_landing_wait' } }),
    '{"timestamp":"2026-11-04T0',
    'not json at all "call_id"',
  ].join('\n');

  let ops;
  assert.doesNotThrow(() => { ops = scanToolCallText(text); });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].op, 'tool-open');
  assert.equal(ops[0].callId, 'c1');

  // Also: empty / non-string inputs.
  assert.deepEqual(scanToolCallText(''), []);
  assert.deepEqual(scanToolCallText(null), []);
  assert.deepEqual(scanToolCallText(undefined), []);
  assert.deepEqual(scanToolCallText(42), []);
});

test('baselineOpenCalls applies the rules', () => {
  const now = Date.parse('2026-11-04T02:00:00.000Z');
  const open = (id, ts) => JSON.stringify({ timestamp: ts, type: 'response_item', payload: { type: 'function_call', call_id: id, name: 'memda_landing_wait' } });

  // (i) unmatched open followed later by a task_started line -> [].
  const i = [open('a', '2026-11-04T01:59:00.000Z'),
    JSON.stringify({ timestamp: '2026-11-04T01:59:30.000Z', type: 'event_msg', payload: { type: 'task_started' } })].join('\n');
  assert.deepEqual(baselineOpenCalls(i, { now }), []);

  // (ii) unmatched open older than maxMs -> [].
  const ii = open('b', '2026-11-03T20:00:00.000Z'); // 6 h before now
  assert.deepEqual(baselineOpenCalls(ii, { now }), []);

  // (iii) unmatched open as the last call, within maxMs -> exactly one tool-open.
  const iii = open('c', '2026-11-04T01:59:55.000Z');
  const r3 = baselineOpenCalls(iii, { now });
  assert.equal(r3.length, 1);
  assert.equal(r3[0].op, 'tool-open');
  assert.equal(r3[0].callId, 'c');

  // (iv) a matched pair -> [].
  const iv = [open('d', '2026-11-04T01:59:00.000Z'),
    JSON.stringify({ timestamp: '2026-11-04T01:59:01.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'd', output: 'x' } })].join('\n');
  assert.deepEqual(baselineOpenCalls(iv, { now }), []);

  // (v) now missing / non-finite -> [].
  assert.deepEqual(baselineOpenCalls(iii, {}), []);
  assert.deepEqual(baselineOpenCalls(iii, { now: NaN }), []);
  assert.deepEqual(baselineOpenCalls(iii), []);

  // boundary: exactly maxMs old is still in flight.
  const edge = open('e', new Date(now - CODEX_TOOL_CALL_MAX_MS).toISOString());
  assert.equal(baselineOpenCalls(edge, { now }).length, 1);
  const past = open('f', new Date(now - CODEX_TOOL_CALL_MAX_MS - 1).toISOString());
  assert.deepEqual(baselineOpenCalls(past, { now }), []);

  // order: remaining opens come back in open order.
  const multi = [open('g', '2026-11-04T01:59:00.000Z'), open('h', '2026-11-04T01:59:10.000Z')].join('\n');
  assert.deepEqual(baselineOpenCalls(multi, { now }).map((o) => o.callId), ['g', 'h']);
});

test('event_msg turn boundaries map to turn-start / turn-end', () => {
  const text = [
    JSON.stringify({ timestamp: '2026-11-04T02:00:00.000Z', type: 'event_msg', payload: { type: 'task_started' } }),
    JSON.stringify({ timestamp: '2026-11-04T02:01:00.000Z', type: 'event_msg', payload: { type: 'task_complete' } }),
  ].join('\n');
  assert.deepEqual(scanToolCallText(text), [
    { op: 'turn-start', at: Date.parse('2026-11-04T02:00:00.000Z') },
    { op: 'turn-end', at: Date.parse('2026-11-04T02:01:00.000Z') },
  ]);
});

test('10,000 synthetic lines scan fast', () => {
  const lines = [];
  for (let i = 0; i < 5000; i++) {
    const ts = new Date(Date.parse('2026-11-04T00:00:00.000Z') + i * 1000).toISOString();
    lines.push(JSON.stringify({ timestamp: ts, type: 'response_item', payload: { type: 'function_call', call_id: `call_${i}`, name: 'memda_landing_wait' } }));
    lines.push(JSON.stringify({ timestamp: ts, type: 'response_item', payload: { type: 'function_call_output', call_id: `call_${i}`, output: 'placeholder' } }));
  }
  const text = lines.join('\n');
  assert.equal(text.split('\n').length, 10000);

  const t0 = process.hrtime.bigint();
  const ops = scanToolCallText(text);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;

  assert.equal(ops.length, 10000);
  assert.equal(ops.filter((o) => o.op === 'tool-open').length, 5000);
  assert.equal(ops.filter((o) => o.op === 'tool-close').length, 5000);
  console.log(`scanToolCallText over 10,000 lines: ${ms.toFixed(1)} ms`);
});
