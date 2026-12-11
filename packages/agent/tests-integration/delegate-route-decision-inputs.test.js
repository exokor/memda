'use strict';

// The route decision record's INPUTS. The
// recorded `delegate_route_decisions` rows all read `{"candidates":[]}` because mcp-server.js forwards
// `execution.harness` (a harness alias such as 'claude-code') and the store used it as an alias of
// the `agent` column ('claude' | 'codex' | 'dsh') -- so `agent = 'claude-code'` matched zero rows.
//
// This is the end-to-end half: the real `emitRouteDecision` seam over a real cloned brain,
// with a `brainWrite` stub that calls `recordRouteDecision` synchronously the way the write worker
// does. It asserts the STORED row: `json_array_length(inputs_json,'$.candidates')` and the harness
// column. The second case -- `agent` omitted, only `harness: 'claude-code'` -- is the exact
// regression this change fixes (it failed before the store learned the alias map).
//
// Integration tier: the fixture is the real brain (tests/helpers/temp-brain-db.js `cloneDb`), so
// it must live here rather than under tests/. Never touches ~/.memda/data, never a port.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain');
const { decideRouteRecord, emitRouteDecision, recordRouteDecision } = require('../llm/delegate-router');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-route-decision-inputs-'));
}

/** The one measured delegate row the stats read has to find: claude, class implement, label set. */
function seedClaudeRow(d) {
  d.prepare(`INSERT INTO helper_outcomes
      (id, cell_key, kind, seq, label, decision, route, model, agent, worker_profile, task_class, created_at)
    VALUES (?, ?, 'delegate', 1, 'accepted', 'accepted', 'route-a', 'model-a', 'claude', 'implementation', 'implement', datetime('now'))`)
    .run('o-claude-1', 'delegate|implement|route-a:model-a');
}

function candidatesOf(d, workerId) {
  return d.prepare("SELECT json_array_length(inputs_json, '$.candidates') AS n FROM delegate_route_decisions WHERE worker_id = ?").get(workerId).n;
}

const decision = decideRouteRecord({
  champion: { route: 'route-a', model: 'model-a' },
  chosen: { route: 'route-b', model: 'model-b' },
  explicit: true,
  routeReason: 'why',
});

test('emitRouteDecision stores the class candidates it read -- with the explicit agent and with the harness alias alone', () => {
  const dir = tmpDir();
  try {
    const d = cloneDb(dir);
    seedClaudeRow(d);
    const writes = [];
    const brainWrite = (method, payload) => {
      writes.push(method);
      return Promise.resolve(recordRouteDecision(d, payload));
    };

    // The call site's shape: both the normalized agent and the harness alias.
    emitRouteDecision({ brainWrite, readDb: () => d, decision, workerId: 'w-agent', taskClass: 'implement', agent: 'claude', harness: 'claude-code' });
    assert.equal(writes.length, 1);
    assert.equal(candidatesOf(d, 'w-agent'), 1, 'the claude row is one candidate');
    const row = d.prepare('SELECT harness, inputs_json FROM delegate_route_decisions WHERE worker_id = ?').get('w-agent');
    assert.equal(row.harness, 'claude-code', 'the harness column still carries the harness alias, unchanged');
    assert.equal(JSON.parse(row.inputs_json).candidates.length, 1);

    // The regression itself: with `agent` omitted and only the harness alias, the store maps
    // 'claude-code' -> 'claude' rather than filtering on the alias and finding nothing.
    emitRouteDecision({ brainWrite, readDb: () => d, decision, workerId: 'w-harness', taskClass: 'implement', harness: 'claude-code' });
    assert.equal(candidatesOf(d, 'w-harness'), 1, 'the store maps the harness alias to the agent column');
  } finally {
    try { brain.closeDb(true); } catch { /* expected: a setup failure may leave the handle already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unknown harness widens to "all agents" -- never zero rows, never an empty record', () => {
  const dir = tmpDir();
  try {
    const d = cloneDb(dir);
    seedClaudeRow(d);
    emitRouteDecision({ brainWrite: (method, payload) => Promise.resolve(recordRouteDecision(d, payload)), readDb: () => d, decision, workerId: 'w-unknown', taskClass: 'implement', harness: 'nonsense' });
    assert.equal(candidatesOf(d, 'w-unknown'), 1, 'an unknown harness is no filter, not zero rows');
  } finally {
    try { brain.closeDb(true); } catch { /* expected: a setup failure may leave the handle already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
