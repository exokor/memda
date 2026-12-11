'use strict';

// The standup materialized-snapshot cache fingerprint (`_timelineSummaryCacheVersion`,
// refreshed every STANDUP_MATERIALIZED_REFRESH_AFTER_MS=1500ms per active session) must read the
// durable row count from the in-memory rowCursorRegistry — the same publish-on-write source
// `_sessionMessageRowsHwm` already uses — instead of running `countSessionMessageRows` SQL on
// main every 1.5s. Cold/pre-seed sessions use version zero until publication.
//
// The registry read MUST be forCtmSession (the union of the ctmId-keyed entry and every agent
// source grouped under that owner), NOT a bare get(ctmId): a session whose rows arrive via a
// LINKED agent source (memda-owned sessions with agent transcripts) would otherwise never bump
// its version and the standup summary would serve stale until the max-age cap.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const nodePath = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const Module = require('node:module');

const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function extractBlock(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

function buildSandbox() {
  const block = extractBlock(
    serverSource,
    'function _timelineSummaryColdCountFallback(ctmId) {',
    '\nasync function _cachedTimelineSummaryForStandup(',
  );
  let sqlCalls = 0;
  const dbModule = {
    countSessionMessageRows(id) {
      sqlCalls += 1;
      return 7; // arbitrary cold-path SQL count
    },
  };
  // Mirrors the REAL registry's forCtmSession contract (lib/row-cursor-registry.js): the result
  // is the union of the sourcesByOwner set for the owner AND the entry keyed directly by the
  // owner id itself, when one exists.
  const rowCursorRegistry = {
    _direct: new Map(),   // sourceId -> entry (entries keyed directly, incl. the ctmId itself)
    _byOwner: new Map(),  // ctmId -> [agent-source entries grouped under this owner]
    get(id) { return this._direct.get(id) || null; },
    forCtmSession(id) {
      const out = [...(this._byOwner.get(id) || [])];
      const direct = this._direct.get(id);
      if (direct) out.push(direct);
      return out;
    },
  };
  const requireFromServerDir = Module.createRequire(nodePath.join(__dirname, '..', 'server.js'));
  const sandbox = {
    Number,
    Map,
    dbModule,
    rowCursorRegistry,
    require: requireFromServerDir,
  };
  vm.runInNewContext(
    `${block}\nthis.version = _timelineSummaryCacheVersion;`,
    sandbox,
  );
  return { sandbox, dbModule, rowCursorRegistry, sqlCallCount: () => sqlCalls };
}

test('R3-3: a session with a direct registry entry uses its rowCount, zero SQL', () => {
  const { sandbox, rowCursorRegistry, sqlCallCount } = buildSandbox();
  rowCursorRegistry._direct.set('ctm-1', { rowCount: 42 });

  const version = sandbox.version('ctm-1', null);

  assert.match(version, /^42:/);
  assert.equal(sqlCallCount(), 0, 'must not call countSessionMessageRows when the registry has a direct entry');
});

test('R3-3: a session with only agent-level entries sums the per-source rowCounts, zero SQL', () => {
  const { sandbox, rowCursorRegistry, sqlCallCount } = buildSandbox();
  rowCursorRegistry._byOwner.set('ctm-2', [{ rowCount: 10 }, { rowCount: 5 }]);

  const version = sandbox.version('ctm-2', null);

  assert.match(version, /^15:/);
  assert.equal(sqlCallCount(), 0);
});

test('R3-3: a session with BOTH a ctmId-keyed entry and linked agent sources sums all of them, and an agent-only bump moves the version', () => {
  const { sandbox, rowCursorRegistry, sqlCallCount } = buildSandbox();
  // The exact shape the feedback flagged: a canonical ctmId-keyed entry AND agent sources
  // grouped under the same owner (memda-owned session with agent transcripts).
  rowCursorRegistry._direct.set('ctm-mixed', { rowCount: 20 });
  rowCursorRegistry._byOwner.set('ctm-mixed', [{ rowCount: 3 }]);

  const v1 = sandbox.version('ctm-mixed', null);
  assert.match(v1, /^23:/, 'count must be the SUM across all sources, not just the canonical entry');

  // Rows arrive via the LINKED agent source only; the canonical entry is untouched. A bare
  // get(ctmId) implementation would return the same version here and serve a stale summary.
  rowCursorRegistry._byOwner.set('ctm-mixed', [{ rowCount: 8 }]);
  const v2 = sandbox.version('ctm-mixed', null);

  assert.notEqual(v1, v2, 'an agent-source-only rowCount bump must change the version');
  assert.match(v2, /^28:/);
  assert.equal(sqlCallCount(), 0);
});

test('R3-3: version changes when the registry rowCount changes (cache-key correctness)', () => {
  const { sandbox, rowCursorRegistry } = buildSandbox();
  rowCursorRegistry._direct.set('ctm-3', { rowCount: 1 });
  const v1 = sandbox.version('ctm-3', null);
  rowCursorRegistry._direct.set('ctm-3', { rowCount: 2 });
  const v2 = sandbox.version('ctm-3', null);
  assert.notEqual(v1, v2);
});

test('R3-3: a cold session uses a zero version without touching SQL', () => {
  const { sandbox, sqlCallCount } = buildSandbox();

  const v1 = sandbox.version('ctm-cold', null);
  const v2 = sandbox.version('ctm-cold', null);
  const v3 = sandbox.version('ctm-cold', null);

  assert.match(v1, /^0:/);
  assert.equal(v1, v2);
  assert.equal(v2, v3);
  assert.equal(sqlCallCount(), 0, 'periodic cold ticks must never query SQLite');
});

test('R3-3: once the registry seeds an entry for a previously-cold session, its version advances', () => {
  const { sandbox, rowCursorRegistry, sqlCallCount } = buildSandbox();

  sandbox.version('ctm-seed', null);
  assert.equal(sqlCallCount(), 0);

  rowCursorRegistry._direct.set('ctm-seed', { rowCount: 99 });
  const seeded = sandbox.version('ctm-seed', null);

  assert.match(seeded, /^99:/);
  assert.equal(sqlCallCount(), 0, 'a seeded registry entry is read directly');
});
