'use strict';

// Recent Sessions machine routing. The
// module owns the pure decisions and the load epoch; it never touches the DOM, and its only side
// effects are the epoch fields it exports (the status renderer is a no-op without a document).

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const {
  recentSourceForFilter,
  recentRequestUrl,
  stampRecentRowsFromMachine,
  recentMachineUnavailableText,
  recentMachineLoad,
  beginRecentLoad,
  recentSourceChanged,
  fetchMachineRecentRows,
  stampRecentBodyFromSource,
  recentNoteFleetBody,
  recentFleetStatusGroups,
} = require('../public/js/core/recent-machine-source.js');

const LOAD_BASE = '/api/recent-sessions?token=tok&limit=200';
const LABELS = new Map([['m-box-a', 'Box Alpha']]);

// A Response stand-in: fetchMachineRecentRows only reads .status and .json().
const res = (status, body) => ({ status, json: async () => body });

test('null is the FLEET source, "" is the hub, a box id is the machine', () => {
  assert.deepStrictEqual(recentSourceForFilter(null), { kind: 'fleet' });
  assert.deepStrictEqual(recentSourceForFilter(''), { kind: 'hub' });
  assert.deepStrictEqual(recentSourceForFilter(undefined), { kind: 'hub' });
  assert.deepStrictEqual(recentSourceForFilter('m-box-a'), { kind: 'machine', machine: 'm-box-a' });
});

test('Local stays byte-identical; All appends &scope=fleet; a box appends &machine=', () => {
  assert.strictEqual(recentRequestUrl(LOAD_BASE, recentSourceForFilter('')), LOAD_BASE);
  assert.strictEqual(recentRequestUrl(LOAD_BASE, recentSourceForFilter(undefined)), LOAD_BASE);
  // All computers is now the fan-out — the one place `scope=fleet` is spelled.
  assert.strictEqual(recentRequestUrl(LOAD_BASE, recentSourceForFilter(null)), LOAD_BASE + '&scope=fleet');
  assert.strictEqual(recentRequestUrl(LOAD_BASE, recentSourceForFilter(null)).endsWith('&scope=fleet'), true);
  assert.strictEqual(
    recentRequestUrl(LOAD_BASE, recentSourceForFilter('m-box-a')),
    LOAD_BASE + '&machine=m-box-a&owner=self',
  );
});

test('a box request carries owner=self, so the box filters to its own rows before its limit', () => {
  assert.strictEqual(
    recentRequestUrl('/x?a=1', { kind: 'machine', machine: 'm' }),
    '/x?a=1&machine=m&owner=self',
  );
  // The hub kind appends nothing at all — no machine= AND no owner=.
  assert.strictEqual(recentRequestUrl('/x?a=1', { kind: 'hub' }), '/x?a=1');
});

test('recentRequestUrl: the machine id is percent-encoded', () => {
  assert.strictEqual(
    recentRequestUrl('/api/sessions/search?q=a%20b&limit=50&token=t', recentSourceForFilter('box/one two')),
    '/api/sessions/search?q=a%20b&limit=50&token=t&machine=box%2Fone%20two&owner=self',
  );
});

test('stamping is by provenance, returns a NEW array, and leaves the input untouched', () => {
  const rows = [{ sessionId: 'a', cwd: '/x' }, { sessionId: 'b' }];
  const stamped = stampRecentRowsFromMachine(rows, 'm-box-a', 'Box Alpha');
  assert.notStrictEqual(stamped, rows);
  assert.deepStrictEqual(stamped, [
    { sessionId: 'a', cwd: '/x', machine: 'm-box-a', machineName: 'Box Alpha' },
    { sessionId: 'b', machine: 'm-box-a', machineName: 'Box Alpha' },
  ]);
  assert.deepStrictEqual(rows, [{ sessionId: 'a', cwd: '/x' }, { sessionId: 'b' }]);
  assert.deepStrictEqual(stampRecentRowsFromMachine(undefined, 'm', 'M'), []);
});

test('a stamped row passes the machine predicate; a hub row does not appear', () => {
  // The predicate the sidebar uses (public/js/session-search-utils.js:932).
  const passes = (s, machineFilter) => String(s.machine || '').trim() === machineFilter;
  const [boxRow] = stampRecentRowsFromMachine([{ sessionId: 'box-1' }], 'm-box-a', 'Box Alpha');
  assert.strictEqual(passes(boxRow, 'm-box-a'), true);
  assert.strictEqual(passes({ sessionId: 'hub-1' }, 'm-box-a'), false);
});

test('502/503/timeout name the box as unreachable; 404 says it is no longer paired; 2xx says nothing', () => {
  const unreachable = "Box Alpha is unreachable — its recent sessions can't be listed right now.";
  assert.strictEqual(recentMachineUnavailableText(502, 'machine_unreachable', 'Box Alpha'), unreachable);
  assert.strictEqual(recentMachineUnavailableText(503, 'peer_credential_missing', 'Box Alpha'), unreachable);
  // A fetch timeout carries no HTTP status (0) and no code.
  assert.strictEqual(recentMachineUnavailableText(0, undefined, 'Box Alpha'), unreachable);
  assert.strictEqual(recentMachineUnavailableText(undefined, 'ETIMEDOUT', 'Box Alpha'), unreachable);
  assert.strictEqual(recentMachineUnavailableText(404, 'machine_unknown', 'Box Alpha'), 'Box Alpha is no longer paired.');
  assert.strictEqual(recentMachineUnavailableText(200, null, 'Box Alpha'), '');
  assert.strictEqual(recentMachineUnavailableText(202, null, 'Box Alpha'), '');
});

test('recentMachineUnavailableText: a missing display name still reads as a sentence', () => {
  assert.strictEqual(
    recentMachineUnavailableText(502, 'machine_unreachable', ''),
    "This computer is unreachable — its recent sessions can't be listed right now.",
  );
});

test('beginRecentLoad opens a new epoch, records the source, and clears the failure text', () => {
  const before = recentMachineLoad.token;
  recentMachineLoad.unavailable = 'stale text';
  const box = beginRecentLoad('m-box-a');
  assert.strictEqual(box.token, before + 1);
  assert.deepStrictEqual(box.source, { kind: 'machine', machine: 'm-box-a' });
  assert.strictEqual(recentMachineLoad.machine, 'm-box-a');
  assert.strictEqual(recentMachineLoad.unavailable, '');
  const fleet = beginRecentLoad(null);
  assert.strictEqual(fleet.token, before + 2);
  assert.deepStrictEqual(fleet.source, { kind: 'fleet' });
  assert.strictEqual(recentMachineLoad.machine, undefined, 'the fleet source names no single box');
  assert.strictEqual(recentMachineLoad.unavailable, '');
});

test('recentSourceChanged tracks the SOURCE KEY, so All <-> Local is a source change', () => {
  beginRecentLoad('m-box-a');
  assert.strictEqual(recentSourceChanged('m-box-a'), false, 'same box: a pure re-render');
  assert.strictEqual(recentSourceChanged('m-laptop'), true, 'box A -> box B reloads');
  assert.strictEqual(recentSourceChanged(null), true, 'a box -> All (fleet) reloads');
  assert.strictEqual(recentSourceChanged(''), true, 'a box -> Local (hub) reloads');
  beginRecentLoad(null);          // fleet epoch
  assert.strictEqual(recentSourceChanged(null), false);
  assert.strictEqual(recentSourceChanged(''), true, 'All (fleet) -> Local (hub) is a DIFFERENT source now');
  assert.strictEqual(recentSourceChanged('m-box-a'), true);
  beginRecentLoad('');            // hub epoch
  assert.strictEqual(recentSourceChanged(''), false, 'same hub source: a pure re-render');
  assert.strictEqual(recentSourceChanged(null), true, 'Local (hub) -> All (fleet) reloads');
});

test('fetchMachineRecentRows asks through &machine= and stamps what comes back', async () => {
  const load = beginRecentLoad('m-box-a');
  const calls = [];
  const rows = await fetchMachineRecentRows((url) => {
    calls.push(url);
    return Promise.resolve(res(200, { sessions: [{ sessionId: 'box-1' }] }));
  }, LOAD_BASE, load, LABELS);
  assert.deepStrictEqual(calls, [LOAD_BASE + '&machine=m-box-a&owner=self']);
  assert.deepStrictEqual(rows, [{ sessionId: 'box-1', machine: 'm-box-a', machineName: 'Box Alpha' }]);
  assert.strictEqual(recentMachineLoad.unavailable, '');
});

test('a bare-array box body is stamped too, and an unknown box falls back to its id', async () => {
  const load = beginRecentLoad('m-unknown');
  const rows = await fetchMachineRecentRows(
    () => Promise.resolve(res(200, [{ sessionId: 'box-2' }])), LOAD_BASE, load, LABELS,
  );
  assert.deepStrictEqual(rows, [{ sessionId: 'box-2', machine: 'm-unknown', machineName: 'm-unknown' }]);
});

test('a failed box yields [] (never a throw) and names itself; 404 says it is gone', async () => {
  const unreachable = await fetchMachineRecentRows(
    () => Promise.resolve(res(502, { error: 'machine_unreachable' })), LOAD_BASE, beginRecentLoad('m-box-a'), LABELS,
  );
  assert.deepStrictEqual(unreachable, []);
  assert.strictEqual(recentMachineLoad.unavailable,
    "Box Alpha is unreachable — its recent sessions can't be listed right now.");

  const gone = await fetchMachineRecentRows(
    () => Promise.resolve(res(404, { code: 'machine_unknown' })), LOAD_BASE, beginRecentLoad('m-gone'), LABELS,
  );
  assert.deepStrictEqual(gone, []);
  assert.strictEqual(recentMachineLoad.unavailable, 'm-gone is no longer paired.');

  // A transport failure (timeout / refused connection) is a failed source, not a rejection.
  const thrown = await fetchMachineRecentRows(
    () => Promise.reject(new Error('ETIMEDOUT')), LOAD_BASE, beginRecentLoad('m-box-a'), LABELS,
  );
  assert.deepStrictEqual(thrown, []);
  assert.strictEqual(recentMachineLoad.unavailable,
    "Box Alpha is unreachable — its recent sessions can't be listed right now.");

  // An unreadable body is likewise a failed source, not a throw.
  const unreadable = await fetchMachineRecentRows(
    () => Promise.resolve({ status: 502, json: async () => { throw new Error('not json'); } }),
    LOAD_BASE, beginRecentLoad('m-box-a'), LABELS,
  );
  assert.deepStrictEqual(unreadable, []);
});

test('a superseded load never publishes its failure text (token, not timing)', async () => {
  const superseded = beginRecentLoad('m-box-a');
  beginRecentLoad(null);                                   // the user moved on to the hub
  const rows = await fetchMachineRecentRows(
    () => Promise.resolve(res(502, { error: 'machine_unreachable' })), LOAD_BASE, superseded, LABELS,
  );
  assert.deepStrictEqual(rows, []);
  assert.strictEqual(recentMachineLoad.unavailable, '');
});

test('a box search body is stamped and carries its provenance machine; a hub body is untouched', () => {
  const body = { results: [{ sessionId: 'hit-1' }], total: 1, degraded: false };
  const boxed = stampRecentBodyFromSource(body, 'm-box-a', LABELS);
  assert.notStrictEqual(boxed, body);
  assert.deepStrictEqual(boxed, {
    _sourceKey: 'machine:m-box-a', _machine: 'm-box-a', results: [{ sessionId: 'hit-1', machine: 'm-box-a', machineName: 'Box Alpha' }], total: 1, degraded: false,
  });
  assert.deepStrictEqual(body, { results: [{ sessionId: 'hit-1' }], total: 1, degraded: false });

  // A fleet / hub body is not row-stamped (the server stamped a fleet body, and `_machine` stays
  // undefined there), but it names its SOURCE so an All <-> Local switch mid-search is detected.
  const fleetBody = stampRecentBodyFromSource(body, null, LABELS);
  assert.deepStrictEqual(fleetBody, { ...body, _sourceKey: 'fleet:' });
  assert.strictEqual(fleetBody.results, body.results, 'rows are not copied or stamped');
  assert.deepStrictEqual(stampRecentBodyFromSource(body, '', LABELS), { ...body, _sourceKey: 'hub:' });
  assert.notStrictEqual(stampRecentBodyFromSource(body, null, LABELS)._sourceKey, stampRecentBodyFromSource(body, '', LABELS)._sourceKey);
  assert.strictEqual(stampRecentBodyFromSource(body, recentSourceForFilter(null), LABELS)._machine, undefined);
  assert.strictEqual(recentNoteFleetBody(body), body, 'the fleet note hands the body straight back');
  // A source object is accepted as well as a raw filter value.
  assert.strictEqual(stampRecentBodyFromSource(body, recentSourceForFilter('m-box-a'), LABELS)._machine, 'm-box-a');
  // A box error body has no results to stamp; the provenance still rides along for the staleness check.
  const errored = stampRecentBodyFromSource({ error: 'machine_unreachable' }, 'm-box-a', LABELS);
  assert.strictEqual(errored._machine, 'm-box-a');
  assert.strictEqual(errored.results, undefined);
  assert.deepStrictEqual(stampRecentBodyFromSource(null, 'm-box-a', LABELS), null);
});

test('one status GROUP per member that is not ok, [] when every member answered', () => {
  const ok = { machine_id: 'ctm-self', machine_name: 'hub-host', status: 'ok', count: 3 };
  assert.deepStrictEqual(recentFleetStatusGroups([]), []);
  assert.deepStrictEqual(recentFleetStatusGroups([ok]), []);
  assert.deepStrictEqual(recentFleetStatusGroups(null), []);
  assert.deepStrictEqual(recentFleetStatusGroups([ok, { machine_id: 'box-a', status: 'ok' }]), []);

  const one = (machine) => recentFleetStatusGroups([machine], 1_000);
  assert.deepStrictEqual(one({ machine_id: 'b1', machine_name: 'Box A', status: 'timeout' }),
    [{ text: "Box A didn't answer in time — its sessions are missing", count: 1, ids: ['b1'] }]);
  assert.deepStrictEqual(one({ machine_id: 'b1', machine_name: 'Box A', status: 'unreachable' }),
    [{ text: 'Box A is unreachable — its sessions are missing', count: 1, ids: ['b1'] }]);
  assert.deepStrictEqual(one({ machine_id: 'b1', machine_name: 'Box A', status: 'skipped' }),
    [{ text: 'Box A is unreachable — its sessions are missing', count: 1, ids: ['b1'] }]);
  assert.deepStrictEqual(one({ machine_id: 'b1', machine_name: 'Box A', status: 'error' }),
    [{ text: 'Box A returned an error — its sessions are missing', count: 1, ids: ['b1'] }]);
  // An unknown status is the error line, never a silent omission.
  assert.deepStrictEqual(one({ machine_id: 'b1', machine_name: 'Box A', status: 'weird' }),
    [{ text: 'Box A returned an error — its sessions are missing', count: 1, ids: ['b1'] }]);
  // `machine_name` wins; a nameless member is the peer word, never its id.
  assert.deepStrictEqual(one({ machine_id: 'b1', status: 'timeout' }),
    [{ text: "another machine didn't answer in time — its sessions are missing", count: 1, ids: ['b1'] }]);
  // Two rows advertising one (name, status) pair are ONE group carrying both ids.
  assert.deepStrictEqual(recentFleetStatusGroups([
    ok,
    { machine_id: 'b1', machine_name: 'Box A', status: 'timeout', as_of: 1_000 },
    { machine_id: 'b2', machine_name: 'Box A', status: 'timeout', as_of: 1_000 },
  ], 1_000), [{ text: "Box A didn't answer in time — its sessions are missing (2 instances)", count: 2, ids: ['b1', 'b2'] }]);
});

test('a status group names the machine through the label helper, never the id', () => {
  const KEY = 'MCowBQYDK2VwAyEA__________________________________________=';
  globalThis.CTMMachineLabel = require('../public/js/core/machine-owner-label.js');
  try {
    // A hostname-style id resolves to the host the box publishes...
    assert.deepStrictEqual(recentFleetStatusGroups([{ machine_id: 'ctm-box-a-3456', status: 'timeout' }], 1_000),
      [{ text: "box-a didn't answer in time — its sessions are missing", count: 1, ids: ['ctm-box-a-3456'] }]);
    // ...a nameless peer keyed by a member key is "another machine", and the key stays machine-readable...
    const peer = recentFleetStatusGroups([{ machine_id: KEY, status: 'timeout' }], 1_000);
    assert.strictEqual(peer[0].text, "another machine didn't answer in time — its sessions are missing");
    assert.deepStrictEqual(peer[0].ids, [KEY]);
    assert.ok(!peer[0].text.includes(KEY), 'the key is never spoken');
    // ...and a peer meta keyed by `machine` (a key nameOf does not read) too.
    const meta = recentFleetStatusGroups([{ machine: 'ctm-work-mac-3456', status: 'timeout' }], 1_000);
    assert.strictEqual(meta[0].text, "another machine didn't answer in time — its sessions are missing");
    for (const group of [peer[0], meta[0]]) {
      assert.equal(globalThis.CTMMachineLabel.looksLikeMachineId(group.text), false, 'a name, never an id');
      assert.ok(!group.text.includes('ctm-work-mac-3456'), 'the raw id is never spoken');
    }
  } finally {
    delete globalThis.CTMMachineLabel;
  }
});

test('the stale line reports a floored age in s / min / h / d (never "just now")', () => {
  const stale = (as_of, now) => recentFleetStatusGroups(
    [{ machine_id: 'b1', machine_name: 'Box A', status: 'stale', as_of }], now,
  )[0].text;
  assert.strictEqual(stale(1_000, 1_000), 'Box A: showing its list from 1 s ago');
  assert.strictEqual(stale(1_000, 1_000 + 59_999), 'Box A: showing its list from 59 s ago');
  assert.strictEqual(stale(1_000, 1_000 + 60_000), 'Box A: showing its list from 1 min ago');
  assert.strictEqual(stale(1_000, 1_000 + 59 * 60_000), 'Box A: showing its list from 59 min ago');
  assert.strictEqual(stale(1_000, 1_000 + 60 * 60_000), 'Box A: showing its list from 1 h ago');
  assert.strictEqual(stale(1_000, 1_000 + 23 * 3_600_000), 'Box A: showing its list from 23 h ago');
  assert.strictEqual(stale(1_000, 1_000 + 24 * 3_600_000), 'Box A: showing its list from 1 d ago');
  assert.strictEqual(stale(1_000, 1_000 + 50 * 3_600_000), 'Box A: showing its list from 2 d ago');
  // Self first, several failures -> several groups, in envelope order.
  assert.deepStrictEqual(
    recentFleetStatusGroups([
      { machine_id: 'ctm-self', machine_name: 'hub-host', status: 'ok' },
      { machine_id: 'b1', machine_name: 'Box A', status: 'timeout' },
      { machine_id: 'b2', machine_name: 'Box B', status: 'unreachable' },
    ], 1_000).map((group) => group.text),
    ["Box A didn't answer in time — its sessions are missing", 'Box B is unreachable — its sessions are missing'],
  );
  // The default `now` is a real clock, so only the shape is asserted here (no wall-clock comparison).
  assert.match(stale(0), /^Box A: showing its list from \d+ (s|min|h|d) ago$/);
});

// The renderer's DOM contract — #recent-fleet-info, the focusable ⓘ button
// aria-describedby -> role=tooltip, Escape dismissing it, and `hidden` when there is nothing to say
// is owned by tests/recent-fleet-status-groups.test.js and deliberately lives in ONE place. The older
// #recent-fleet-status element test is deleted with the element itself.

test('the module ships: index.html loads it on the active-session-groups.js line', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const line = html.split('\n').find(l => l.includes('js/core/active-session-groups.js'));
  assert.ok(line && line.includes('js/core/recent-machine-source.js'), 'script tag must ride the same line');
});

// ── capped Computers menu ──
// This block lives HERE, not in tests/active-session-groups.test.js: that file is 1498 lines of the
// 1500-line file-size cap (lint/file-size.config.json), so the block falls back to this file.
// The unit test-file count ceiling has zero headroom, so no new test file either.
// The module is loaded the way its own unit test loads it: the real session-commands.js machine section,
// then the module, in one vm context (the browser's global scope).
const { describe } = require('node:test');
const vm = require('vm');

describe('capped Computers menu', () => {
  const commandsSource = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'session-commands.js'), 'utf8');
  const moduleSource = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'active-session-groups.js'), 'utf8');
  // `module.exports` is supplied so the loader reads the module's OWN export block (never a
  // hand-written destructuring list): a name that is missing pre-change fails its own assertion
  // instead of throwing the whole suite at load.
  const ctx = { module: { exports: {} } };
  vm.createContext(ctx);
  vm.runInContext(commandsSource.slice(
    commandsSource.indexOf('// ── Machine chip'),
    commandsSource.indexOf('function createSessionsOverviewTab()'),
  ), ctx, { filename: 'session-commands.js#machine-chip' });
  vm.runInContext(moduleSource, ctx, { filename: 'active-session-groups.js' });
  const machineSource = ctx.module.exports;

  const row = (machine, machineName, extra = {}) => ({ meta: { ...(machine ? { machine } : {}), ...(machineName ? { machineName } : {}), ...extra } });
  // Cross-realm values (the module runs in a vm context) are compared as plain JSON shapes.
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const texts = (model) => Array.from(model.options, (o) => o.text);
  const values = (model) => Array.from(model.options, (o) => o.value);
  // entries for a machine -> session-count map, Local ('') first.
  const fixture = (counts) => {
    const entries = [];
    for (const [machine, n] of counts) for (let i = 0; i < n; i += 1) entries.push(row(machine, machine === '' ? '' : machine.slice(2).toUpperCase()));
    return entries;
  };

  // Captured from the UNCHANGED module before this change landed; both the before and after runs must
  // satisfy these literals unedited. That is the "1-4 computers is byte-identical" promise.
  const BYTE_IDENTICAL_FIXTURES = [
    {
      name: 'N=1 local only, filter null (show false)',
      counts: [['', 1]], filter: null,
      expected: {
        show: false,
        options: [
          { value: 'computer:*', text: '✓ All computers' },
          { value: 'computer:', text: 'Local' },
        ],
        signature: '[null,[["","Local"]]]',
      },
    },
    {
      name: 'N=2 local + A, filter null',
      counts: [['', 1], ['m-a', 1]], filter: null,
      expected: {
        show: true,
        options: [
          { value: 'computer:*', text: '✓ All computers' },
          { value: 'computer:', text: 'Local' },
          { value: 'computer:m-a', text: 'A' },
        ],
        signature: '[null,[["","Local"],["m-a","A"]]]',
      },
    },
    {
      name: 'N=3 local + A + B, filter null',
      counts: [['', 1], ['m-a', 1], ['m-b', 1]], filter: null,
      expected: {
        show: true,
        options: [
          { value: 'computer:*', text: '✓ All computers' },
          { value: 'computer:', text: 'Local' },
          { value: 'computer:m-a', text: 'A' },
          { value: 'computer:m-b', text: 'B' },
        ],
        signature: '[null,[["","Local"],["m-a","A"],["m-b","B"]]]',
      },
    },
    {
      name: 'N=3 local + A + B, filter is a present key (m-a)',
      counts: [['', 1], ['m-a', 1], ['m-b', 1]], filter: 'm-a',
      expected: {
        show: true,
        options: [
          { value: 'computer:*', text: 'All computers' },
          { value: 'computer:', text: 'Local' },
          { value: 'computer:m-a', text: '✓ A' },
          { value: 'computer:m-b', text: 'B' },
        ],
        signature: '["m-a",[["","Local"],["m-a","A"],["m-b","B"]]]',
      },
    },
    {
      name: 'N=4 local + A + B, filter a key whose sessions are gone (m-gone)',
      counts: [['', 1], ['m-a', 1], ['m-b', 1]], filter: 'm-gone',
      lastLabels: new Map([['m-gone', 'Old box']]),
      expected: {
        show: true,
        options: [
          { value: 'computer:*', text: 'All computers' },
          { value: 'computer:', text: 'Local' },
          { value: 'computer:m-a', text: 'A' },
          { value: 'computer:m-b', text: 'B' },
          { value: 'computer:m-gone', text: '✓ Old box' },
        ],
        signature: '["m-gone",[["","Local"],["m-a","A"],["m-b","B"],["m-gone","Old box"]]]',
      },
    },
  ];

  test('N<=4 output is byte-identical to the pre-change model (regression pin)', () => {
    for (const f of BYTE_IDENTICAL_FIXTURES) {
      const m = machineSource.activeComputerMenuModel(fixture(f.counts), f.filter, f.lastLabels);
      assert.deepStrictEqual(plain({ show: m.show, options: m.options, signature: m.signature }), f.expected, f.name);
      if (f.counts.length <= 4) assert.notStrictEqual(m.capped, true, `${f.name}: nothing is capped at N<=4`);
    }
    assert.strictEqual(machineSource.activeComputerMenuModel([row('', '')], null).show, false, 'Local-only with filter null hides the group');
  });

  // The fixture: Local 1; A 5, B 2, C 3, D 3, E 1 (C and D tie at 3; C wins on label).
  const SIX = [['', 1], ['m-a', 5], ['m-b', 2], ['m-c', 3], ['m-d', 3], ['m-e', 1]];

  test('N=6 with filter null shows All, Local, A, C, then the find row', () => {
    const m = machineSource.activeComputerMenuModel(fixture(SIX), null);
    assert.strictEqual(m.show, true);
    assert.deepStrictEqual(texts(m), ['✓ All computers', 'Local', 'A', 'C', 'Search all 6 computers…']);
    assert.deepStrictEqual(values(m), ['computer:*', 'computer:', 'computer:m-a', 'computer:m-c', 'computer-find']);
    assert.strictEqual(values(m)[values(m).length - 1], 'computer-find');
    assert.strictEqual(m.capped, true);
    assert.strictEqual(m.total, 6);
    // counts never appear in the option text or the signature
    assert.ok(texts(m).every((t) => !/\d+\s*(active|sessions?)/i.test(t) || t === 'Search all 6 computers…'));
    assert.strictEqual(m.signature, JSON.stringify([null, [['', 'Local'], ['m-a', 'A'], ['m-c', 'C']], 6]));
  });

  test('N=6 with the E filter keeps ✓ E in the capped list', () => {
    const m = machineSource.activeComputerMenuModel(fixture(SIX), 'm-e');
    assert.deepStrictEqual(texts(m), ['All computers', 'Local', 'A', 'C', '✓ E', 'Search all 6 computers…']);
    assert.deepStrictEqual(values(m), ['computer:*', 'computer:', 'computer:m-a', 'computer:m-c', 'computer:m-e', 'computer-find']);
    assert.strictEqual(Array.from(texts(m)).filter((t) => t.startsWith('✓')).length, 1);
    assert.strictEqual(m.capped, true);
    assert.strictEqual(m.total, 6);
    // the kept filter's own label comes through even though its sessions are gone
    const gone = machineSource.activeComputerMenuModel(fixture(SIX), 'm-gone', new Map([['m-gone', 'Old box']]));
    assert.strictEqual(texts(gone).includes('✓ Old box'), true);
    assert.strictEqual(gone.total, 7, 'N counts the kept filter key too');
  });

  test('a churn that keeps the shown set keeps the signature; one that swaps it (or changes N) does not', () => {
    const base = [['', 1], ['m-a', 6], ['m-b', 1], ['m-c', 5], ['m-d', 4], ['m-e', 1]];
    const before = machineSource.activeComputerMenuModel(fixture(base), null);
    assert.deepStrictEqual(texts(before), ['✓ All computers', 'Local', 'A', 'C', 'Search all 6 computers…']);
    // one session moves from C to A: A 7 / C 4, C still outranks D(4) on label -> same shown set
    const moved = machineSource.activeComputerMenuModel(fixture([['', 1], ['m-a', 7], ['m-b', 1], ['m-c', 4], ['m-d', 4], ['m-e', 1]]), null);
    assert.deepStrictEqual(texts(moved), texts(before));
    assert.strictEqual(moved.signature, before.signature, 'counts are not in the signature');
    // two more sessions on D make it outrank C -> the shown set (and signature) changes
    const swapped = machineSource.activeComputerMenuModel(fixture([['', 1], ['m-a', 7], ['m-b', 1], ['m-c', 4], ['m-d', 6], ['m-e', 1]]), null);
    assert.notStrictEqual(swapped.signature, before.signature);
    assert.deepStrictEqual(texts(swapped), ['✓ All computers', 'Local', 'A', 'D', 'Search all 6 computers…']);
    // a 7th computer changes N (and the find row)
    const seventh = machineSource.activeComputerMenuModel(fixture(base.concat([['m-f', 1]])), null);
    assert.notStrictEqual(seventh.signature, before.signature);
    assert.strictEqual(texts(seventh)[texts(seventh).length - 1], 'Search all 7 computers…');
    assert.strictEqual(seventh.total, 7);
  });

  test('parseActiveComputerOptionValue carries the computer-find sentinel; all other inputs unchanged', () => {
    assert.strictEqual(machineSource.ACTIVE_COMPUTER_FIND_VALUE, 'computer-find');
    assert.strictEqual(machineSource.ACTIVE_COMPUTER_FIND, '\u0000find');
    assert.strictEqual(machineSource.parseActiveComputerOptionValue('computer-find'), machineSource.ACTIVE_COMPUTER_FIND);
    assert.notStrictEqual(machineSource.parseActiveComputerOptionValue('computer-find'), 'computer-find');
    assert.strictEqual(machineSource.parseActiveComputerOptionValue('computer:*'), null);
    assert.strictEqual(machineSource.parseActiveComputerOptionValue('computer:'), '');
    assert.strictEqual(machineSource.parseActiveComputerOptionValue('computer:m-sparrow'), 'm-sparrow');
    for (const v of ['by_project', '', undefined, null, 5]) assert.strictEqual(machineSource.parseActiveComputerOptionValue(v), undefined);
  });

  test('picker rows are All (total), Local, then display order, with exactly one current row', () => {
    // Invented boxes only (privacy): a nickname-style label and a hostname-style label.
    const entries = [row('', ''), row('m-boxalpha', 'Box-Alpha')];
    for (let i = 0; i < 12; i += 1) entries.push(row('m-sparrow', 'sparrow-7f2a'));
    const rows = (filter, lastLabels) => Array.from(machineSource.activeComputerPickerRows(entries, filter, lastLabels), (r) => ({ ...r }));
    assert.deepStrictEqual(rows(null).map((r) => [r.key, r.label, r.count, r.current]), [
      [null, 'All computers', 14, true],
      ['', 'Local', 1, false],
      ['m-boxalpha', 'Box-Alpha', 1, false],
      ['m-sparrow', 'sparrow-7f2a', 12, false],
    ]);
    assert.strictEqual(rows(null).filter((r) => r.current).length, 1);
    const filtered = rows('m-sparrow');
    assert.strictEqual(filtered.filter((r) => r.current).length, 1);
    assert.strictEqual(filtered.find((r) => r.key === 'm-sparrow').current, true);
    assert.strictEqual(filtered.find((r) => r.key === null).current, false, 'the All row is not current under a filter');
    // a kept active filter whose sessions are gone keeps its last label and a zero count
    const kept = Array.from(machineSource.activeComputerPickerRows(fixture([['', 1]]), 'm-gone', new Map([['m-gone', 'Old box']])), (r) => ({ ...r }));
    assert.deepStrictEqual(kept.map((r) => [r.key, r.label, r.count, r.current]), [
      [null, 'All computers', 1, false],
      ['', 'Local', 1, false],
      ['m-gone', 'Old box', 0, true],
    ]);
  });

  test('picker match is trimmed and case-insensitive, hides All, and a key-only match has no label hit', () => {
    const rows = Array.from(machineSource.activeComputerPickerRows([row('', ''), row('m-sparrow', 'sparrow-7f2a'), row('m-kestrel', 'Kestrel-lab')], null), (r) => ({ ...r }));
    const match = (q) => Array.from(machineSource.activeComputerPickerMatch(rows, q), (r) => ({ ...r, hit: r.hit === null ? null : Array.from(r.hit) }));
    assert.deepStrictEqual(match('').map((r) => r.hit), [null, null, null, null]);
    assert.strictEqual(match('').length, 4, 'an empty query keeps every row, All included');
    const spa = match('  SPA  ');
    assert.strictEqual(spa.length, 1);
    assert.strictEqual(spa[0].label, 'sparrow-7f2a');
    assert.deepStrictEqual(spa[0].hit, [0, 3]);
    assert.strictEqual(spa.some((r) => r.key === null), false, 'All computers is hidden while a query is typed');
    const byKey = match('m-kes');
    assert.strictEqual(byKey.length, 1);
    assert.strictEqual(byKey[0].key, 'm-kestrel');
    assert.strictEqual(byKey[0].hit, null, 'a key-only match has no label hit');
    assert.deepStrictEqual(match('zzz'), []);
  });

  test('a hostile label stays plain text in the capped options and the picker rows', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const entries = [row('', ''), row('m-a', 'A'), row('m-b', 'B'), row('m-c', 'C')];
    for (let i = 0; i < 4; i += 1) entries.push(row('m-evil', evil));
    const m = machineSource.activeComputerMenuModel(entries, null);
    assert.strictEqual(m.total, 5);
    assert.ok(texts(m).includes(evil), 'the label appears verbatim as option text');
    assert.strictEqual(texts(m).filter((t) => t === evil).length, 1);
    assert.ok(machineSource.activeComputerPickerRows(entries, null).map((r) => ({ ...r })).some((r) => r.label === evil));
    assert.doesNotMatch(moduleSource, /innerHTML/);
  });

  test('boundary: N=5 is the first capped menu, N=4 is untouched', () => {
    const four = machineSource.activeComputerMenuModel(fixture([['', 1], ['m-a', 1], ['m-b', 1], ['m-c', 1]]), null);
    assert.strictEqual(four.capped, undefined);
    assert.strictEqual(values(four).includes('computer-find'), false);
    assert.strictEqual(values(four).length, 5, 'All computers + Local + 3 machines');
    const five = machineSource.activeComputerMenuModel(fixture([['', 1], ['m-a', 1], ['m-b', 1], ['m-c', 1], ['m-d', 1]]), null);
    assert.strictEqual(five.capped, true);
    assert.strictEqual(five.total, 5);
    // all counts tie at 1, so the shown set is Local plus the first two by display order (A, B)
    assert.deepStrictEqual(texts(five), ['✓ All computers', 'Local', 'A', 'B', 'Search all 5 computers…']);
  });

  test('exports: counts, constants and the three new functions are on the module', () => {
    const counts = machineSource.activeComputerSessionCounts(fixture([['', 2], ['m-a', 1]]));
    assert.deepStrictEqual(Array.from(counts.entries()).map(([k, v]) => `${k}=${v}`).sort(), ['=2', 'm-a=1']);
    assert.strictEqual(machineSource.ACTIVE_COMPUTER_MENU_FULL_MAX, 4, 'threshold');
    assert.strictEqual(machineSource.ACTIVE_COMPUTER_MENU_SHOWN, 3, 'shown-set size');
    for (const name of ['ACTIVE_COMPUTER_MENU_FULL_MAX', 'ACTIVE_COMPUTER_MENU_SHOWN', 'ACTIVE_COMPUTER_FIND', 'ACTIVE_COMPUTER_FIND_VALUE', 'activeComputerSessionCounts', 'activeComputerPickerRows', 'activeComputerPickerMatch']) {
      assert.ok(name in machineSource, `${name} must be exported`);
    }
  });
});
