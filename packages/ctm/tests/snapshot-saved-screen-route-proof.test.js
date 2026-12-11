'use strict';

// @test-inputs: ../public/index.html ../public/js/terminal-bootstrap-client.js ../lib/terminal-attach-geometry.js ../lib/ws/state-sync.js ../server/parts/35-cached-snapshot.js ../server/parts/55-set-deferred.js ../public/js/index/
//
// A saved-screen serve -- a parked placeholder's `*-deferred-cache` screen, or the `*-started-cache`
// screen replayed to carried-over clients right after the revive -- is painted as-is but is NOT
// evidence of a route to the live process: neither serve comes with a subscription to that process.
// `onSnapshot` used to stamp `_terminalRouteBootstrapSocketGeneration` for every snapshot that did
// not carry `ptyAlive:false`, so the tab believed it held a live route it did not have;
// `hasCurrentRouteProof` (public/index.html:16532-16536) then read true and activating the tab
// skipped `_requestTerminalBootstrap`, freezing the screen on its pre-park content (a live incident
// left a session's screen frozen two hours behind the transcript above it).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { snapshotProvesRoute } = require('../public/js/terminal-bootstrap-client');
const { extractFunctionSource, maskStringsAndComments } = require('../../../tools/source-slice');

const PROJECT_ROOT = path.join(__dirname, '..');

function readProjectFile(relative) {
  return fs.readFileSync(path.join(PROJECT_ROOT, relative), 'utf8');
}

// The one predicate the client keys on: the two saved-screen suffixes every producer already
// emits. A producer that renames its source re-opens the hole, so both ends are pinned here.
const SAVED_SCREEN_SOURCE = /-(?:deferred|started)-cache$/;

// The producer pin. `needle` is the verbatim source text of the serve; `source` is the
// restoreSource value that text produces (`35-cached-snapshot.js` and `55-set-deferred.js` fall
// back to a template literal, so their `source` is the fallback value the box actually sends).
// `55-set-deferred.js`'s serve moved into the module-scope helper `_announceDeferredRestoreStarted`
// whose template reads `${source}-started-cache` with `source = announceOpts.source
// || 'deferred-start'`; the verbatim serve is therefore pinned here and the VALUE it produces is
// proven by executing that helper in the deferred-restore helper test below.
const SAVED_SCREEN_PRODUCERS = [
  { file: 'lib/terminal-attach-geometry.js', needle: "restoreSource: 'attach-deferred-cache'", source: 'attach-deferred-cache' },
  { file: 'lib/terminal-attach-geometry.js', needle: "restoreSource: 'terminal-bootstrap-deferred-cache'", source: 'terminal-bootstrap-deferred-cache' },
  { file: 'lib/terminal-attach-geometry.js', needle: "restoreSource: 'reflow-deferred-cache'", source: 'reflow-deferred-cache' },
  { file: 'lib/ws/state-sync.js', needle: "restoreSource: 'snapshot-deferred-cache'", source: 'snapshot-deferred-cache' },
  { file: 'server/parts/35-cached-snapshot.js', needle: "`${source || 'restore'}-deferred-cache`", source: 'restore-deferred-cache' },
  { file: 'server/parts/55-set-deferred.js', needle: "`${source}-started-cache`", source: 'deferred-start-started-cache' },
];

test('a saved-screen serve is never route evidence, whatever producer sent it', () => {
  for (const producer of SAVED_SCREEN_PRODUCERS) {
    assert.equal(snapshotProvesRoute({ restoreSource: producer.source, id: 's1', rows: 24, cols: 80 }), false,
      `${producer.file} sends ${producer.source}: a saved screen proves no route`);
  }
});

test('error and ptyAlive:false still withhold the route proof (the pre-existing exclusions)', () => {
  assert.equal(snapshotProvesRoute({ ptyAlive: false, restoreSource: 'terminal-bootstrap' }), false,
    'a placeholder that says ptyAlive:false proves no route');
  assert.equal(snapshotProvesRoute({ error: true }), false, 'an error payload proves no route');
  assert.equal(snapshotProvesRoute(null), false, 'no message proves no route');
});

test('a live-route serve still stamps, including every other *-cache variant', () => {
  for (const restoreSource of ['terminal-bootstrap', 'attach', 'attach-cache', 'snapshot-cache', 'restore-spawn-seed', 'reflow']) {
    assert.equal(snapshotProvesRoute({ restoreSource }), true,
      `${restoreSource} is served on a live, subscribed route and still proves it`);
  }
  assert.equal(snapshotProvesRoute({ id: 's1', rows: 24 }), true,
    'a snapshot with no restoreSource is unchanged');
});

test('every saved-screen producer still names a *-deferred-cache / *-started-cache source', () => {
  for (const producer of SAVED_SCREEN_PRODUCERS) {
    const fileSource = readProjectFile(producer.file);
    assert.ok(fileSource.includes(producer.needle),
      `producer pin: ${producer.file} no longer serves the saved screen ${producer.needle} (a rename re-opens the hole)`);
    assert.match(producer.source, SAVED_SCREEN_SOURCE,
      `${producer.file}: ${producer.source} must still end in -deferred-cache or -started-cache`);
  }
});

// The behavioural pin (a route/producer test beats a text pin). The producer pin only proves the
// `*-started-cache` suffix survived as text; a later change moved the serve into the module-scope
// `_announceDeferredRestoreStarted`, so this EXECUTES the real helper and proves the exact
// restoreSource value the box sends -- the fallback `deferred-start-started-cache` (the producer
// pin's own `source`) plus an explicit caller source. It then feeds that value through the one
// client predicate to show the served screen is still a saved screen, never route evidence.
test('the deferred-restore helper still serves the saved screen with the pinned source', () => {
  const producer = SAVED_SCREEN_PRODUCERS.find(p => p.file === 'server/parts/55-set-deferred.js');
  assert.ok(producer, 'the 55-set-deferred.js producer pin must exist');
  const { text } = extractFunctionSource(readProjectFile(producer.file), '_announceDeferredRestoreStarted');
  const announce = vm.runInNewContext(`(${text})`);
  const served = [];
  const sendSnapshot = (client, session, sessionId, cols, rows, source, opts) => {
    served.push({ source, restoreSource: opts?.restoreSource });
    return false;
  };
  const clients = [{ readyState: 1 }];
  const noop = () => {};
  announce(clients, { clients: [] }, { sessionId: 's1', cols: 80, rows: 24 }, noop, sendSnapshot);
  announce(clients, { clients: [] }, { sessionId: 's1', cols: 80, rows: 24, source: 'attach' }, noop, sendSnapshot);
  assert.deepEqual(served, [
    { source: 'deferred-start', restoreSource: producer.source },
    { source: 'attach', restoreSource: 'attach-started-cache' },
  ], 'the helper must serve ${source || \'deferred-start\'}-started-cache, matching the producer pin');
  for (const call of served) {
    assert.match(call.restoreSource, SAVED_SCREEN_SOURCE,
      `${call.restoreSource} must end in -started-cache`);
    assert.equal(snapshotProvesRoute({ restoreSource: call.restoreSource }), false,
      `${call.restoreSource}: the served screen is a saved screen, never route evidence`);
  }
});

test('onSnapshot stamps the route proof only through TerminalBootstrapClient.snapshotProvesRoute', () => {
  const html = readProjectFile('public/index.html');
  const { text } = extractFunctionSource(html, 'onSnapshot', { maskedSource: maskStringsAndComments(html) });
  const stamps = text.match(/_terminalRouteBootstrapSocketGeneration/g) || [];
  assert.equal(stamps.length, 1, 'onSnapshot has exactly one route-proof assignment');
  const assignmentIndex = text.indexOf('s._terminalRouteBootstrapSocketGeneration = ');
  const guardIndex = text.slice(0, assignmentIndex).lastIndexOf('if (');
  assert.ok(guardIndex >= 0, 'the route-proof assignment is still guarded by an if');
  const guard = text.slice(guardIndex, assignmentIndex);
  assert.match(guard, /TerminalBootstrapClient\.snapshotProvesRoute\(msg\)/,
    'the guard calls the shared saved-screen predicate, not an inlined duplicate');
});
