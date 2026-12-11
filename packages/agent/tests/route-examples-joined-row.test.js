'use strict';

// The labeller must return `owner_prose` for the row CTM's ledger now writes for ONE turn — the
// route decision AND the turn's tool counters on the same row.
//
// Before the join the hub stored the turn as TWO rows that never met: the decision row (a verdict, no
// tools) and the tool row (tools, no verdict). The labeller reads tools from the row it is given, so
// it saw no tools on the decision row and labelled every turn `none`. This file feeds
// `labelTurn` the JOINED row shape the fix produces — a plain object, the
// same shape `listTurnRoutes` returns — and pins the label. No brain, no database, no I/O: pure.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { labelTurn } = require('../memory/route-examples');

// The tool name CTM writes into `tools_json` for the owner-writing check (lib/turn-route-ledger.js
// #CHECK_TOOL_SUFFIX is the same suffix). Spelled once here so the fixture reads like the ledger row.
const WRITING_CHECK_TOOL = 'mcp__memda__memda_writing_check';

/** A `turn_routes` row as the ledger now stores it: the decision half joined with the tool half. */
function joinedRow({ tools = {}, sinkCalls = 0, editPaths = 0, v1Family = null } = {}) {
  return {
    session_id: 'sess-fixture-1',
    prompt_id: 'turn-fixture-1',
    session_role: 'owner',
    label: null,
    v1_family: v1Family,
    tools_json: JSON.stringify(tools),
    sink_calls: sinkCalls,
    edit_paths: editPaths,
  };
}

describe('the labeller reads the joined turn row', () => {
  test('a turn whose tools include the writing check labels owner_prose', () => {
    // The exact shape the fix produces for a writing turn: the verdict from the decision half and the
    // check call from the tool half, on ONE row.
    const row = joinedRow({
      v1Family: 'code',
      tools: { Read: 1, [WRITING_CHECK_TOOL]: 1 },
      editPaths: 1,
    });
    assert.equal(labelTurn(row), 'owner_prose');
  });

  test('the same turn stored as two rows is exactly why recognition never learned', () => {
    // The pre-join shape: the decision row alone (a verdict, no tools) labels `none`, and the tool row
    // alone is a different row the labeller never joins.
    const decisionRow = joinedRow({ v1Family: 'prose', tools: {}, editPaths: 0 });
    assert.equal(labelTurn(decisionRow), 'none', 'a verdict with no tool calls is not owner prose');
    const toolRow = joinedRow({ tools: { [WRITING_CHECK_TOOL]: 1 } });
    assert.equal(labelTurn(toolRow), 'owner_prose', 'the other half would have labelled correctly — alone');
  });

  test('a joined code turn labels code, and a sink still wins', () => {
    assert.equal(labelTurn(joinedRow({ v1Family: 'code', tools: { Read: 2, Bash: 1 }, editPaths: 3 })), 'code');
    assert.equal(labelTurn(joinedRow({ v1Family: 'prose', tools: { Read: 1 }, sinkCalls: 1 })), 'owner_prose');
  });

  test('the row may arrive with tools_json already parsed (the object form)', () => {
    const row = joinedRow({ tools: { [WRITING_CHECK_TOOL]: 2 } });
    row.tools_json = { [WRITING_CHECK_TOOL]: 2 };
    assert.equal(labelTurn(row), 'owner_prose');
  });
});
