'use strict';

// The terminal
// sync chip can only name a restarting box if the hub's own machine fact reaches it. The `sessions`
// frame rows already carry that fact (they are what the machine chip renders from, server-side
// lib/remote-machine-catalog.js), so refreshSessionMachineChips records the latest `{name, health}`
// per session id as it walks the frame, and the terminal-sync predicate reads it back by session id.
//
// Loads the REAL machine-chip section of public/js/core/session-commands.js -- the same real-source
// slice tests/active-session-groups.test.js:24-31 uses, for the same reason: the section's helpers
// are module-private, so a per-function extraction cannot call them. The store itself lives in
// public/js/terminal-bootstrap-client.js (session-commands.js is size-frozen, so recording must cost
// it no line); the vm context below gets that real module as the `TerminalBootstrapClient` global,
// exactly as the browser's script order does, and every assertion reads back through its public API.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const commandsSource = fs.readFileSync(path.join(root, 'public', 'js', 'core', 'session-commands.js'), 'utf8');
const bootstrapClient = require('../public/js/terminal-bootstrap-client');

const SECTION_START = '// ── Machine chip';
const SECTION_END = 'function createSessionsOverviewTab()';
const start = commandsSource.indexOf(SECTION_START);
const end = commandsSource.indexOf(SECTION_END);
assert.ok(start > 0 && end > start, 'expected the session-commands.js machine-chip section boundaries');

// The only globals the section can touch at call time are `TerminalBootstrapClient` (the store),
// `window` (CSS.escape, for the toolbar reparent lookup) and `document.querySelector` (which finds
// no mounted chip here -- exactly the "recording must not depend on the repaint" case).
function loadSection(globals) {
  const context = { window: {}, document: { querySelector: () => null }, ...globals };
  vm.createContext(context);
  vm.runInContext(commandsSource.slice(start, end), context, { filename: 'session-commands.js#machine-chip' });
  return context;
}

const context = loadSection({ TerminalBootstrapClient: bootstrapClient });
const record = (rows) => context.refreshSessionMachineChips(rows);
// machineHealthOf returns a fresh object built in THIS realm, so deepEqual compares it directly --
// and the field-by-field read below doubles as the "reader hands back a copy" assertion.
const readFacts = (id) => {
  const fact = bootstrapClient.machineHealthOf(id);
  return fact ? { name: fact.name, health: fact.health } : null;
};

test('a machine row is recorded as {name, health}, even with no chip mounted to repaint', () => {
  bootstrapClient._resetMachineHealth();
  assert.equal(record([{ id: 'a', meta: { machine: 'm1', machineName: 'box-a', machineHealth: 'restarting' } }]), 0,
    'no chip is mounted in this context, so the repaint itself is a no-op -- the record is not');
  assert.deepEqual(readFacts('a'), { name: 'box-a', health: 'restarting' });
});

test('a later frame replaces the fact, and the reader hands back a copy', () => {
  bootstrapClient._resetMachineHealth();
  record([{ id: 'a', meta: { machine: 'm1', machineName: 'box-a', machineHealth: 'restarting' } }]);
  record([{ id: 'a', meta: { machine: 'm1', machineName: 'box-a', machineHealth: 'reachable' } }]);
  assert.deepEqual(readFacts('a'), { name: 'box-a', health: 'reachable' });

  const handed = bootstrapClient.machineHealthOf('a');
  handed.health = 'mutated-by-the-caller';
  handed.name = 'mutated-by-the-caller';
  assert.deepEqual(readFacts('a'), { name: 'box-a', health: 'reachable' },
    'the returned object is a copy: a caller cannot rewrite the recorded fact');
});

test('a local row records nothing, and an unknown id reads back null', () => {
  bootstrapClient._resetMachineHealth();
  record([{ id: 'local', label: 'tools', pid: 7 }]);
  assert.equal(bootstrapClient.machineHealthOf('local'), null);
  assert.equal(bootstrapClient.machineHealthOf('never-seen'), null);
  assert.equal(bootstrapClient.machineHealthOf(undefined), null);
  assert.equal(bootstrapClient.machineHealthOf(''), null);
});

test('top-level facts and a sessionId key are read as-is (the shapes the hub really sends)', () => {
  bootstrapClient._resetMachineHealth();
  // lib/remote-machine-catalog.js merges the three fields at the TOP level of a row, and a box
  // catalog row is identified by `id` or `sessionId` -- both spellings _machineRowId reads.
  record([
    { sessionId: 'b', machine: 'm2', machineName: 'Example Book', machineHealth: 'restarting' },
    { _id: 'c', machine: 'm3', machineName: '', machineHealth: 'restarting' },
    { id: 'local-2', machine: '', machineName: '', machineHealth: 'reachable' },
  ]);
  assert.deepEqual(readFacts('b'), { name: 'Example Book', health: 'restarting' });
  assert.deepEqual(readFacts('c'), { name: 'a machine', health: 'restarting' },
    'a nameless box is the module\'s own no-helper word, never its machine id');
  assert.equal(bootstrapClient.machineHealthOf('local-2'), null,
    'the empty-machine rows the hub adds for local sessions record nothing');
});

test('a non-array or empty frame is inert and never clears what an earlier frame recorded', () => {
  bootstrapClient._resetMachineHealth();
  record([{ id: 'd', meta: { machine: 'm4', machineName: 'box-a', machineHealth: 'restarting' } }]);
  assert.equal(record(null), 0);
  assert.equal(record([]), 0);
  assert.deepEqual(readFacts('d'), { name: 'box-a', health: 'restarting' });
});

test('the recorded fact is what the chip predicate reads back by session id', () => {
  bootstrapClient._resetMachineHealth();
  record([{ _id: 'e', meta: { machine: 'm5', machineName: 'box-a', machineHealth: 'restarting' } }]);
  const chip = bootstrapClient.terminalBootstrapChipState({ retryable: true, retryCount: 1, budget: 5, sessionId: 'e' });
  assert.equal(chip.restarting, true);
  assert.equal(chip.text, 'box-a is restarting — reconnecting…');
  assert.equal(chip.detail, 'box-a is restarting for an update. The terminal reconnects when it is back.');
});

test('a frame with no TerminalBootstrapClient in scope still renders chips', () => {
  // The call is typeof-guarded: an older/sliced load order (or a bare page that never loaded the
  // module) must not throw out of the frame handler just because the store is missing.
  const bare = loadSection({});
  assert.equal(bare.refreshSessionMachineChips([{ id: 'f', meta: { machine: 'm6', machineName: 'box-a' } }]), 0,
    'no store and no mounted chip: the walk completes and reports nothing repainted');
});
