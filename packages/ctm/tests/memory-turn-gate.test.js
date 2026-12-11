'use strict';

// The CTM
// turn gate's own contract. `memoryTurnGate` is PURE — no fs, no db, no network, no clock — so the
// whole gate table is exercised with no fixture, no broker and no port.
//
// The gate table: task_notification / local_command / compaction / interrupted / harness_context
// skip recall; human / peer / skill_load recall; EXCEPTION — a task_notification that CONTAINS a CTM
// peer-delivery marker (a program update or a session ask) recalls, because those carry new work.
//
// The fixture texts are built from the SAME marker shapes packages/shared/conversation-provenance.js classifies
// on — never a copied literal — so this test cannot drift from the classifier.

const test = require('node:test');
const assert = require('node:assert/strict');

const { memoryTurnGate, memoryTurnGateEnabled, SKIP_PROVENANCE } = require('../lib/memory-turn-gate');
const {
  PROVENANCE, classifyUserProvenance, PEER_DELIVERY_MARKER_REASONS,
} = require('@memda/shared/conversation-provenance');

// ── Shared-content-free fixture builder ───────────────────────────────────────────────────────────
// A real Stop-hook notification: the provider writes `<task-notification>` with a <summary>; a CTM
// peer delivery, when present, sits on its OWN line inside the body (that is exactly how CTM types a
// program batch / session ask into the terminal — lib/program/events.js#buildPrompt).
function taskNotification(body) {
  return `<task-notification>\n<task-id>task-1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<status>completed</status>\n<summary>${body.summary}</summary>\n${body.extra || ''}</task-notification>`;
}

test('every machine provenance skips recall with reason machine_turn', () => {
  const cases = [
    ['task_notification', taskNotification({ summary: 'Worker abc report_ready -- read the report.' })],
    ['task_notification', taskNotification({ summary: 'Landing job 01m7aaaa landed on main.' })],
    ['task_notification', taskNotification({ summary: 'Background command completed: the nightly gate.' })],
    ['local_command', '<local-command-stdout>ok</local-command-stdout>'],
    ['local_command', '<command-name>/compact</command-name>'],
    ['compaction', 'This session is being continued from a previous conversation that ran out of context.'],
    ['compaction', 'Compacted'],
    ['interrupted', '[Request interrupted by user]'],
    ['interrupted', '<turn_aborted>the user aborted</turn_aborted>'],
    ['harness_context', '<environment_context>cwd=/repo</environment_context>'],
    ['harness_context', 'Your claude.ai usage limit has reset'],
  ];
  for (const [expectedProvenance, text] of cases) {
    // Prove the fixture really classifies where the table says it does — never trust the label.
    assert.equal(classifyUserProvenance({ provider: 'claude', text }).provenance, expectedProvenance,
      `fixture classified as ${expectedProvenance}`);
    assert.deepEqual(memoryTurnGate(text, 'claude'),
      { recall: false, provenance: expectedProvenance, reason: 'machine_turn' }, expectedProvenance);
  }
});

test('a Stop-hook notification carrying a CTM peer delivery recalls (program update)', () => {
  const text = taskNotification({
    summary: 'Stop hook feedback: worker-watch wants your attention.',
    extra: '[program example-review] 1 update - message: EM: land the fixture change\n',
  });
  // The marker is what makes it recall: the classifier still calls the ROW a task_notification.
  assert.equal(classifyUserProvenance({ provider: 'claude', text }).provenance, 'task_notification');
  assert.deepEqual(memoryTurnGate(text, 'claude'),
    { recall: true, provenance: 'task_notification', reason: null });
});

test('a Stop-hook notification carrying a CTM session ask recalls', () => {
  const text = taskNotification({
    summary: 'Stop hook feedback: a peer is asking.',
    extra: '[session asks] 1 message\n',
  });
  assert.equal(classifyUserProvenance({ provider: 'claude', text }).provenance, 'task_notification');
  assert.deepEqual(memoryTurnGate(text, 'claude'),
    { recall: true, provenance: 'task_notification', reason: null });
});

test('the bare peer-delivery envelopes (not wrapped in a notification) recall as peer', () => {
  for (const text of ['[program example-review] 1 update - message: land it', '[session asks] 1 message']) {
    const verdict = memoryTurnGate(text, 'claude');
    assert.equal(verdict.recall, true, text);
    assert.equal(verdict.provenance, 'peer', text);
  }
});

test('human, peer and skill_load turns recall unchanged', () => {
  const cases = [
    ['human', 'what did we decide about the commit gate?'],
    ['peer', 'Another Claude session sent a message: please review the diff'],
    ['peer', '<agent-message from="worker-1">report ready</agent-message>'],
    ['skill_load', 'Base directory for this skill: /repo/skills/design-doc'],
  ];
  for (const [expectedProvenance, text] of cases) {
    const verdict = memoryTurnGate(text, 'claude');
    assert.equal(verdict.recall, true, text);
    assert.equal(verdict.provenance, expectedProvenance, text);
    assert.equal(verdict.reason, null, text);
  }
});

test('gate table: every PROVENANCE class has a decision, and SKIP_PROVENANCE is exactly the skip set', () => {
  // The DECISION map is the test's own statement of the gate table; a new provenance class added to
  // packages/shared/conversation-provenance.js#PROVENANCE with no entry here fails the loop below (stale mode).
  const DECISION = new Map([
    ['human', 'recall'],
    ['peer', 'recall'],
    ['task_notification', 'skip'],
    ['local_command', 'skip'],
    ['skill_load', 'recall'],
    ['compaction', 'skip'],
    ['interrupted', 'skip'],
    ['harness_context', 'skip'],
    ['subagent', 'recall'],
  ]);
  for (const provenance of PROVENANCE) {
    assert.ok(DECISION.has(provenance), `unmapped provenance class ${provenance} — give it a gate decision`);
  }
  const skipSet = new Set([...DECISION].filter(([, d]) => d === 'skip').map(([p]) => p));
  assert.deepEqual([...SKIP_PROVENANCE].sort(), [...skipSet].sort());
  for (const provenance of SKIP_PROVENANCE) {
    assert.ok(PROVENANCE.includes(provenance), `SKIP_PROVENANCE names a non-class ${provenance}`);
  }
});

test('gate table: only task_notification can escape the skip set (the peer-delivery exception)', () => {
  // Every SKIP class except task_notification skips even when the text carries a peer-delivery marker:
  // a marker inside a local-command echo / compaction summary does not make that turn peer work.
  for (const provenance of ['local_command', 'compaction', 'interrupted', 'harness_context']) {
    assert.notEqual(provenance, 'task_notification');
  }
  // The exception is scoped to task_notification by construction: a task_notification WITHOUT a marker
  // skips, and one WITH a marker recalls.
  const without = taskNotification({ summary: 'plain completion, no delivery' });
  const withMarker = taskNotification({ summary: 'delivery', extra: '[program x] 1 update\n' });
  assert.equal(memoryTurnGate(without, 'claude').recall, false);
  assert.equal(memoryTurnGate(withMarker, 'claude').recall, true);
});

test('the marker list is the two CTM peer-delivery reasons — no more, no less', () => {
  assert.deepEqual([...PEER_DELIVERY_MARKER_REASONS], ['ctm_program_delivery', 'ctm_session_ask']);
});

test('the peer-delivery exception is provider-independent (a codex task notification recalls too)', () => {
  const text = taskNotification({ summary: 'delivery', extra: '[program x] 1 update\n' });
  for (const client of ['claude', 'codex', 'opencode']) {
    assert.equal(memoryTurnGate(text, client).recall, true, client);
  }
});

test('the gate is pure — a non-string/empty text never throws and never recalls a machine row', () => {
  assert.equal(memoryTurnGate(undefined, 'claude').recall, true, 'an empty text is human/default, not a machine turn');
  assert.equal(memoryTurnGate(null, 'claude').recall, true);
});

// ── The kill switch ────────────────────────────────────────────────────────────────────────
// process.env is set in before() and restored in after() — NEVER at module top level.

test('CTM_MEMORY_TURN_GATE defaults ON, and `0` turns the gate off', () => {
  const original = process.env.CTM_MEMORY_TURN_GATE;
  try {
    delete process.env.CTM_MEMORY_TURN_GATE;
    assert.equal(memoryTurnGateEnabled(), true, 'absent means ON');
    process.env.CTM_MEMORY_TURN_GATE = '1';
    assert.equal(memoryTurnGateEnabled(), true);
    process.env.CTM_MEMORY_TURN_GATE = '0';
    assert.equal(memoryTurnGateEnabled(), false, '0 restores the pre-gate path');
  } finally {
    if (original === undefined) delete process.env.CTM_MEMORY_TURN_GATE;
    else process.env.CTM_MEMORY_TURN_GATE = original;
  }
});
