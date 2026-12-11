'use strict';

// The census must read the shape
// the Codex leads now emit. A launch change
// (`features.code_mode.direct_only_tool_namespaces=["mcp__memda"]`) makes ONE Memda call appear in a
// rollout as both
// * `event_msg` / `item_completed` with `item.type === 'McpToolCall'` — the record that carries the
// result — and
// * a BARE `response_item` `function_call` named `memda_worker_wait` / `memda_worker_status` (no
// `mcp__memda__` prefix) followed by its `function_call_output`,
// while code-mode `exec` scripts still spell the same tool `mcp__memda__memda_worker_wait`.
// Recognising only the code-mode spelling yields 0 rows for a rollout that carries such waits; the
// structure below mirrors that rollout's shape (field NAMES only — the `item_completed`
// item's call id lives in `item.id` and is byte-equal to the matching `function_call.call_id`).
//
// Pure: the synthetic rollout is written to a temp directory in `before()`; no CLI is spawned, no
// database is opened, and nothing is written inside the repository.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const census = require('../bin/lead-wait-census.js');

const SINCE = '2026-10-05T00:00:00Z';
const UNTIL = '2026-10-06T00:00:00Z';
const W0 = Date.parse(SINCE);
const W1 = Date.parse(UNTIL);

/* ------------------------------------------------------------------ *
 * Synthetic rollout records (structure only, no real content)
 * ------------------------------------------------------------------ */

/** A code-mode `exec` script whose only tool call is the prefixed Memda wait, and its result. */
function execWait(callId, ts, resultText) {
  return [
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'custom_tool_call',
        name: 'exec',
        call_id: callId,
        input: 'const r = await tools.mcp__memda__memda_worker_wait({ctm_session_id: "w1"});\ntext(r.output);',
      },
    },
    { timestamp: ts, type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: callId, output: resultText } },
  ];
}

/** The direct MCP spelling: one `event_msg`/`item_completed` McpToolCall carrying the result.
 * (revised): a lead launch may name EITHER server (`memda` pre-split, `memda-wait` after).*/
function mcpItemCompleted(callId, ts, tool, resultText, server = 'memda') {
  return {
    timestamp: ts,
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'McpToolCall',
        id: callId,
        server,
        tool,
        arguments: {},
        readOnlyHint: true,
        status: 'completed',
        result: { content: [{ type: 'text', text: resultText }] },
      },
    },
  };
}

/** The same direct call as a bare `function_call` (name un-prefixed). */
function bareWaitCall(callId, ts, tool) {
  return {
    timestamp: ts,
    type: 'response_item',
    payload: { type: 'function_call', name: tool, namespace: 'mcp__memda', arguments: '{}', call_id: callId },
  };
}

/** ...and as its `function_call_output`, whose body is Codex's own wrapper plus the result text. */
function bareWaitOutput(callId, ts, outputText) {
  return {
    timestamp: ts,
    type: 'response_item',
    payload: { type: 'function_call_output', call_id: callId, output: `Wall time: 90.0000 seconds\nOutput:\n${outputText}` },
  };
}

/** A bare `write_stdin` poll and its still-running result. */
function writeStdinPoll(callId, ts) {
  return [
    {
      timestamp: ts,
      type: 'response_item',
      payload: { type: 'function_call', name: 'write_stdin', arguments: JSON.stringify({ session_id: 9001, chars: '' }), call_id: callId },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: callId, output: JSON.stringify({ session_id: 9001, output: '' }) },
    },
  ];
}

function writeRollout(dir, name, records) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  return file;
}

/** The report shape `runWaitPass` hands `scanRolloutForWaits` (the same accumulator the CLI uses). */
function emptyReport() {
  const report = {
    rows: [], sleepDurations: [], nextTools: new Map(), dropped: new Map(),
    wait(call) { report.rows.push(call); },
    sleepDuration(ms) { report.sleepDurations.push(ms); },
    sleepNext(label) { report.nextTools.set(label, (report.nextTools.get(label) || 0) + 1); },
    droppedWait(reason) { report.dropped.set(reason, (report.dropped.get(reason) || 0) + 1); },
  };
  return report;
}

let dir = null;
let directShapePath = null;
let sameIdPath = null;
let sameIdReversedPath = null;

test.before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-wait-census-direct-'));
  // One wait of every shape the launches produce — code-mode exec, direct item_completed, bare
  // function_call (a DIFFERENT call id) and a write_stdin poll — in one rollout, in call order.
  const shape = [
    ...execWait('call-exec-1', '2026-10-05T01:00:00.000Z', '{"woke_on":"report_ready","waited_ms":12000}'),
    mcpItemCompleted('call-direct-item-1', '2026-10-05T01:10:00.000Z', 'memda_worker_wait', '{"woke_on":"timeout","waited_ms":30000}'),
    bareWaitCall('call-direct-bare-1', '2026-10-05T01:20:00.000Z', 'memda_worker_wait'),
    bareWaitOutput('call-direct-bare-1', '2026-10-05T01:21:25.000Z', '{"woke_on":"terminal","waited_ms":90000}'),
    ...writeStdinPoll('call-poll-1', '2026-10-05T01:30:00.000Z'),
  ];
  directShapePath = writeRollout(dir, 'rollout-direct-shape.jsonl', shape);

  // In the streaming order (function_call -> item_completed -> function_call_output, one shared call
  // id; the completion arrives well after the call, far outside any timestamp window).
  // The result text of each record differs, so the row proves WHICH record was classified.
  sameIdPath = writeRollout(dir, 'rollout-same-id.jsonl', [
    bareWaitCall('call-same-id-1', '2026-10-05T02:00:00.000Z', 'memda_worker_wait'),
    mcpItemCompleted('call-same-id-1', '2026-10-05T02:01:28.000Z', 'memda_worker_wait', '{"woke_on":"timeout","waited_ms":88000}'),
    bareWaitOutput('call-same-id-1', '2026-10-05T02:01:28.500Z', '{"woke_on":"terminal","waited_ms":90000}'),
  ]);

  // The same pair with the output arriving BEFORE the completion: still one row (the streaming order
  // then decides which record's text was classified).
  sameIdReversedPath = writeRollout(dir, 'rollout-same-id-reversed.jsonl', [
    bareWaitCall('call-same-id-2', '2026-10-05T03:00:00.000Z', 'memda_worker_wait'),
    bareWaitOutput('call-same-id-2', '2026-10-05T03:00:00.500Z', '{"woke_on":"terminal","waited_ms":90000}'),
    mcpItemCompleted('call-same-id-2', '2026-10-05T03:00:01.000Z', 'memda_worker_wait', '{"woke_on":"timeout","waited_ms":88000}'),
  ]);
});

test.after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

/* ------------------------------------------------------------------ *
 *
 * ------------------------------------------------------------------ */

test('every wait shape the leads emit is one row, in the same families', async () => {
  const report = emptyReport();
  await census.scanRolloutForWaits(directShapePath, { w0: W0, w1: W1 }, report);

  // Exactly four waits: the code-mode exec wait, the item_completed wait, the bare function_call wait
  // and the write_stdin poll. Nothing is dropped and nothing is counted twice.
  assert.equal(report.rows.length, 4);
  assert.equal([...report.dropped.values()].reduce((a, b) => a + b, 0), 0);
  assert.deepEqual(
    report.rows.map((row) => `${row.rowLabel} => ${row.outcome}`).sort(),
    [
      'memda_worker_wait [direct] => NEWS: terminal',
      'memda_worker_wait [direct] => NOTHING: timeout',
      'memda_worker_wait [inside exec] => NEWS: report_ready',
      'write_stdin poll [direct] => NOTHING: still running',
    ].sort(),
  );

  // Families: memda_worker_wait x3 (one inside exec, two direct), write_stdin poll x1.
  assert.deepEqual(
    report.rows.map((row) => row.labels.join('+')).sort(),
    ['memda_worker_wait', 'memda_worker_wait', 'memda_worker_wait', 'write_stdin poll'],
  );
  const table = census.tallyWaitRows(report.rows);
  assert.deepEqual(
    [...table].map(([label, entry]) => [label, entry.calls, entry.nothing]).sort(),
    [
      ['memda_worker_wait [direct]', 2, 1],
      ['memda_worker_wait [inside exec]', 1, 0],
      ['write_stdin poll [direct]', 1, 1],
    ],
  );

  // The code-mode spelling is unchanged: the exec row keeps its yield and its `inside exec` label.
  const execRow = report.rows.find((row) => row.rowLabel === 'memda_worker_wait [inside exec]');
  assert.equal(execRow.yieldMs, 'default');
  assert.deepEqual(execRow.labels, ['memda_worker_wait']);
  // A direct row carries no code-mode yield.
  assert.equal(report.rows.find((row) => row.rowLabel === 'memda_worker_wait [direct]').yieldMs, null);

  // Requirement 1's map, both spellings, both tools — family names do not change.
  assert.deepEqual(census.waitLabelsOf(['memda_worker_wait'], ''), ['memda_worker_wait']);
  assert.deepEqual(census.waitLabelsOf(['memda_worker_status'], ''), ['memda_worker_status']);
  assert.deepEqual(census.waitLabelsOf(['mcp__memda__memda_worker_wait'], ''), ['memda_worker_wait']);
  assert.deepEqual(census.waitLabelsOf(['mcp__memda__memda_worker_status'], ''), ['memda_worker_status']);
  // (revised): the LEAD wait-split namespace spelling maps to the SAME family.
  assert.deepEqual(census.waitLabelsOf(['mcp__memda_wait__memda_worker_wait'], ''), ['memda_worker_wait']);
  assert.deepEqual(census.waitLabelsOf(['mcp__memda_wait__memda_worker_status'], ''), ['memda_worker_status']);
});

/* ------------------------------------------------------------------ *
 * (revised)
 * ------------------------------------------------------------------ */

test('a memda-wait item_completed wait counts exactly like a memda one', async () => {
  // Same direct record, only `server` differs — the wait-split server must be recognised.
  const splitPath = writeRollout(dir, 'rollout-wait-split-server.jsonl', [
    mcpItemCompleted('call-wait-split-1', '2026-10-05T05:00:00.000Z', 'memda_worker_wait', '{"woke_on":"terminal","waited_ms":90000}', 'memda-wait'),
  ]);
  const report = emptyReport();
  await census.scanRolloutForWaits(splitPath, { w0: W0, w1: W1 }, report);

  assert.equal(report.rows.length, 1, 'the memda-wait completion is recognised, not skipped');
  assert.equal(report.rows[0].rowLabel, 'memda_worker_wait [direct]');
  assert.deepEqual(report.rows[0].labels, ['memda_worker_wait']);
  // The result text rides through the same enrichment path.
  assert.equal(report.rows[0].outcome, 'NEWS: terminal');
});

/* ------------------------------------------------------------------ *
 *
 * ------------------------------------------------------------------ */

test('one call seen as item_completed AND as a bare function_call counts once', async () => {
  const report = emptyReport();
  await census.scanRolloutForWaits(sameIdPath, { w0: W0, w1: W1 }, report);

  assert.equal(report.rows.length, 1, 'the item_completed and the function_call share one call id');
  assert.equal(report.rows[0].rowLabel, 'memda_worker_wait [direct]');
  assert.equal(report.rows[0].labels[0], 'memda_worker_wait');
  // The item_completed carries the result, so ITS text is what the NEWS/NOTHING rule reads.
  assert.equal(report.rows[0].outcome, 'NOTHING: timeout');

  // Same id, output first: still one row.
  const reversed = emptyReport();
  await census.scanRolloutForWaits(sameIdReversedPath, { w0: W0, w1: W1 }, reversed);
  assert.equal(reversed.rows.length, 1);
  assert.equal(reversed.rows[0].rowLabel, 'memda_worker_wait [direct]');
  assert.equal(reversed.rows[0].outcome, 'NEWS: terminal');
});

test('a wait outside the window is still not counted, in either spelling', async () => {
  const outside = writeRollout(dir, 'rollout-outside-window.jsonl', [
    mcpItemCompleted('call-early-item-1', '2026-10-04T23:59:00.000Z', 'memda_worker_wait', '{"woke_on":"timeout"}'),
    bareWaitCall('call-early-bare-1', '2026-10-04T23:59:30.000Z', 'memda_worker_wait'),
    bareWaitOutput('call-early-bare-1', '2026-10-04T23:59:31.000Z', '{"woke_on":"terminal"}'),
    mcpItemCompleted('call-in-item-1', '2026-10-05T04:00:00.000Z', 'memda_worker_status', '{"status":"working"}'),
  ]);
  const report = emptyReport();
  await census.scanRolloutForWaits(outside, { w0: W0, w1: W1 }, report);
  assert.deepEqual(report.rows.map((row) => `${row.rowLabel} => ${row.outcome}`), ['memda_worker_status [direct] => NOTHING: working']);
});
