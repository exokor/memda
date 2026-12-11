'use strict';

// The harness/agent vocabulary on the stats read. `readDelegateStats` groups `helper_outcomes` by
// its `agent` column ('claude' | 'codex' | 'dsh'), but its callers speak harness aliases
// ('claude-code' | 'codex-cli' | 'dsh-acp'). Treating one as the other made every filter match zero
// rows -- every route-decision row read {"candidates":[]}. The store now maps
// through lib/harness-agent.js, and an unknown value widens to "all agents".
//
// Runs against the real cloned brain fixture (tests/helpers/temp-brain-db.js `cloneDb`) with rows
// written straight into `helper_outcomes`; the handle comes back from the helper, so this file
// never requires the brain module itself (unit tier).
//
// The meta half pins the OTHER consumer of the same table: llm/worker-mcp-routing.js's
// `normalizeWorkerExecutionOptions` must agree with lib/harness-agent.js's HARNESS_AGENT key for
// key, so the map cannot drift into two copies again.

const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cloneDb } = require('./helpers/temp-brain-db');
const { readDelegateStats } = require('../lib/helper-rules/store');
const { HARNESS_AGENT, KNOWN_AGENTS, agentFilterOf } = require('../lib/harness-agent');
const { normalizeWorkerExecutionOptions } = require('../llm/worker-mcp-routing');

const ROUTE = 'route-a';
const MODEL = 'model-a';

let dir;
let d;
let seq = 0;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-stats-agent-'));
  d = cloneDb(dir);
});

after(() => {
  try { d.close(); } catch { /* expected: a setup failure may leave the handle already closed */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  d.exec('DELETE FROM helper_outcomes');
  seq = 0;
});

/** One measured delegate row: the label is the bucket the stats read groups by. */
function insertRow(agent, label) {
  seq += 1;
  d.prepare(`INSERT INTO helper_outcomes
      (id, cell_key, kind, seq, label, decision, route, model, agent, worker_profile, task_class, created_at, helper_usd)
    VALUES (?, ?, 'delegate', ?, ?, ?, ?, ?, ?, 'implementation', 'implement', datetime('now'), 0.25)`)
    .run(`o-${seq}`, `delegate|implement|${ROUTE}:${MODEL}`, seq, label, label, ROUTE, MODEL, agent);
}

test('every filter is a known agent -- the harness alias maps, an explicit agent wins, an unknown value widens', () => {
  // 5 claude rows (3 reworked, 2 failed) + 1 codex row, all on one (route, model).
  for (const label of ['reworked', 'reworked', 'reworked', 'failed', 'failed']) insertRow('claude', label);
  insertRow('codex', 'reworked');

  const byHarness = readDelegateStats(d, { harness: 'claude-code' });
  assert.equal(byHarness.length, 1, 'one (route, model) bucket, not zero');
  assert.equal(byHarness[0].n, 5, "'claude-code' reads the claude rows");
  assert.equal(byHarness[0].reworked, 3);
  assert.equal(byHarness[0].failed, 2);
  assert.equal(byHarness[0].route, ROUTE);
  assert.equal(byHarness[0].model, MODEL);

  assert.equal(readDelegateStats(d, { agent: 'codex' })[0].n, 1, 'the explicit agent is used as given');
  // An unknown harness is not a value in the column's vocabulary: no filter, never zero rows.
  assert.equal(readDelegateStats(d, { harness: 'nonsense' })[0].n, 6);
  // An explicit known agent wins over a conflicting harness alias.
  assert.equal(readDelegateStats(d, { agent: 'claude', harness: 'codex-cli' })[0].n, 5);
  assert.equal(readDelegateStats(d, {})[0].n, 6);
});

test('agentFilterOf is the one rule -- agent first, harness second, each by its own vocabulary', () => {
  assert.equal(agentFilterOf({ harness: 'claude-code' }), 'claude');
  assert.equal(agentFilterOf({ harness: 'codex-cli' }), 'codex');
  assert.equal(agentFilterOf({ agent: 'dsh' }), 'dsh');
  assert.equal(agentFilterOf({ agent: 'claude', harness: 'codex-cli' }), 'claude', 'the explicit agent wins');
  // Older callers put the agent name in `harness` (the module's own signature name); each value
  // is resolved by its own vocabulary, so those calls keep their meaning instead of widening.
  assert.equal(agentFilterOf({ harness: 'codex' }), 'codex');
  assert.equal(agentFilterOf({ harness: 'claude' }), 'claude');
  assert.equal(agentFilterOf({ agent: 'claude-code' }), 'claude', 'a harness alias in `agent` maps too');
  for (const input of [undefined, {}, { agent: '' }, { harness: '' }, { agent: 5, harness: null }, { agent: 'nonsense' }, { agent: 'nonsense', harness: 'nonsense' }]) {
    assert.equal(agentFilterOf(input), '', `no filter for ${JSON.stringify(input)}`);
  }
  assert.equal(agentFilterOf({ agent: 'nonsense', harness: 'claude-code' }), 'claude', 'an unknown value is skipped, never a zero-row filter');
  assert.deepEqual([...KNOWN_AGENTS].sort(), ['claude', 'codex', 'dsh']);
});

test("normalizeWorkerExecutionOptions agrees with HARNESS_AGENT key for key, and still refuses the two bad shapes", () => {
  for (const key of Object.keys(HARNESS_AGENT)) {
    const { agent, harness } = normalizeWorkerExecutionOptions({ harness: key });
    assert.equal(agent, HARNESS_AGENT[key], `${key} -> ${HARNESS_AGENT[key]}`);
    assert.equal(harness, key, 'the harness alias is preserved on the way out');
  }
  assert.equal(normalizeWorkerExecutionOptions({}).harness, 'claude-code', 'the default harness is unchanged');
  assert.equal(normalizeWorkerExecutionOptions({}).agent, HARNESS_AGENT['claude-code']);
  assert.throws(() => normalizeWorkerExecutionOptions({ harness: 'x' }), (err) => err.code === 'harness_invalid');
  assert.throws(() => normalizeWorkerExecutionOptions({ harness: 'constructor' }), (err) => err.code === 'harness_invalid', 'a prototype member is not a harness');
  assert.throws(() => normalizeWorkerExecutionOptions({ agent: 'claude', harness: 'codex-cli' }), (err) => err.code === 'harness_conflict');
  assert.throws(() => normalizeWorkerExecutionOptions({ agent: 'nonsense' }), (err) => err.code === 'agent_invalid');
});
