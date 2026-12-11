'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildMemoryLedger } = require('../lib/memory-ledger');

test('memory ledger reconciles named owners and leaves an explicit native residual', () => {
  const ledger = buildMemoryLedger({
    processMemory: { rss: 1_000, heapUsed: 250, external: 80, arrayBuffers: 30 },
    processTreeRssBytes: 1_600,
    caches: {
      messageResponses: { bytes: 100, highWaterBytes: 120 },
      terminalSnapshots: { bytes: 150, highWaterBytes: 180 },
    },
    workers: {
      readPool: [{ heapUsed: 90, external: 20, arrayBuffers: 10, openConnections: 1 }],
      dbOwner: { kind: 'thread', rss: 1_000, heapUsed: 40, external: 5, arrayBuffers: 2, openConnections: 1 },
      providerIndex: { rss: 300, heapUsed: 70, external: 10, arrayBuffers: 5, openConnections: 0 },
    },
  });

  assert.equal(ledger.primaryRssBytes, 1_000);
  assert.equal(ledger.processTreeRssBytes, 1_600);
  assert.equal(ledger.namedRetainedBytes, 485);
  assert.equal(ledger.cacheOwnerBytes, 250, 'cache owners are a breakdown, not double-counted RSS');
  assert.equal(ledger.residualNativeBytes, 515);
  assert.equal(ledger.reconciliationDeltaBytes, 515);
  assert.equal(ledger.reconciliationOverageBytes, 0);
  assert.equal(ledger.reconciliationStatus, 'reconciled');
  assert.equal(ledger.childProcessRssBytes, 300, 'thread RSS is the primary process RSS, not a child');
  assert.equal(ledger.unattributedTreeRssBytes, 300);
  assert.equal(ledger.openSqliteConnections, 2);
  // Footprint field not supplied -> present as null, never absent.
  assert.equal(ledger.physFootprintBytes, null);
  assert.deepEqual(ledger.mirrors, []);
  assert.equal(ledger.mirrorEstBytesTotal, 0);
});

test('physFootprintBytes is null when the footprint read failed, a number when it sampled', () => {
  const failed = buildMemoryLedger({ processMemory: { rss: 100 }, physFootprintBytes: null });
  assert.equal(failed.physFootprintBytes, null);

  const sampled = buildMemoryLedger({ processMemory: { rss: 100 }, physFootprintBytes: 76_202_700.8 });
  assert.equal(sampled.physFootprintBytes, 76_202_700);
});

test('mirrors report passes through and sums estBytes without touching other fields', () => {
  const ledger = buildMemoryLedger({
    processMemory: { rss: 100 },
    mirrors: [
      { sessionId: 'a', cols: 80, rows: 24, scrollbackRows: 10000, bufferLength: 500, estBytes: 480_000, visibility: 'visible' },
      { sessionId: 'b', cols: 80, rows: 24, scrollbackRows: 10000, bufferLength: 100, estBytes: 96_000, visibility: 'hidden' },
    ],
  });
  assert.equal(ledger.mirrors.length, 2);
  assert.equal(ledger.mirrors[0].sessionId, 'a');
  assert.equal(ledger.mirrorEstBytesTotal, 576_000);
});

// mirrorAttributedBytesTotal sums estBytes plus
// the three previously-invisible attribution fields; poolHostBaseMB isolates the pool host's
// own process weight once the sweep's platform.sessionHostPool.footprintMB is known.
test('mirrorAttributedBytesTotal sums all four attribution fields; poolHostBaseMB subtracts it from the sweep footprint', () => {
  const ledger = buildMemoryLedger({
    processMemory: { rss: 100 },
    mirrors: [
      { sessionId: 'a', estBytes: 100_000, revisionStoreBytes: 50_000, recentFramesBytes: 1_000, liveEvidenceBytes: 2_000 },
      { sessionId: 'b', estBytes: 30_000, revisionStoreBytes: 0, recentFramesBytes: 0, liveEvidenceBytes: 0 },
    ],
    poolHostFootprintMB: 233,
  });
  assert.equal(ledger.mirrorAttributedBytesTotal, 183_000);
  const expectedBaseMB = Math.round((233 - 183_000 / (1024 * 1024)) * 10) / 10;
  assert.equal(ledger.poolHostBaseMB, expectedBaseMB);
  assert.ok(ledger.poolHostBaseMB < 233, 'attributed bytes must reduce the base below the raw footprint');
});

test('poolHostBaseMB is null (never a fabricated number) when the pool-host footprint is unknown', () => {
  const ledger = buildMemoryLedger({
    processMemory: { rss: 100 },
    mirrors: [{ sessionId: 'a', estBytes: 1_000, revisionStoreBytes: 0, recentFramesBytes: 0, liveEvidenceBytes: 0 }],
    poolHostFootprintMB: null,
  });
  assert.equal(ledger.poolHostBaseMB, null);
  assert.equal(ledger.mirrorAttributedBytesTotal, 1_000, 'attribution total is still computed even with an unknown footprint');
});

test('mirrorAttributedBytesTotal is 0 and poolHostBaseMB is null when mirrors/footprint are both absent', () => {
  const ledger = buildMemoryLedger({ processMemory: { rss: 100 } });
  assert.equal(ledger.mirrorAttributedBytesTotal, 0);
  assert.equal(ledger.poolHostBaseMB, null);
});

test('pools defaults to {} when absent, backward compatible', () => {
  const ledger = buildMemoryLedger({ processMemory: { rss: 100 } });
  assert.deepEqual(ledger.pools, {});
});

test('pools passes through gauges verbatim (archivePending, frameEmitterSessions, sessionDiagnosticsSessions, terminalTailSessions)', () => {
  const ledger = buildMemoryLedger({
    processMemory: { rss: 100 },
    pools: {
      archivePending: { rows: 42, bytes: 4_536, dropped: 3 },
      frameEmitterSessions: 5,
      sessionDiagnosticsSessions: 7,
      terminalTailSessions: 2,
    },
  });
  assert.deepEqual(ledger.pools.archivePending, { rows: 42, bytes: 4_536, dropped: 3 });
  assert.equal(ledger.pools.frameEmitterSessions, 5);
  assert.equal(ledger.pools.sessionDiagnosticsSessions, 7);
  assert.equal(ledger.pools.terminalTailSessions, 2);
});

test('malformed pools input (non-object) does not throw, yields {}', () => {
  const ledger = buildMemoryLedger({ processMemory: { rss: 100 }, pools: 'nope' });
  assert.deepEqual(ledger.pools, {});
});

// pools.mcpGateway is server.js's own gauge (built by
// fetchMcpGatewayLedgerStatus from the gateway's /_status), passed through
// buildMemoryLedger verbatim exactly like the pool gauges above --
// no ledger-lib change was needed, same "pools is a pure pass-through" shape.
test('pools.mcpGateway passes through verbatim (reachable gateway)', () => {
  const mcpGateway = {
    reachable: true,
    servers: {
      'codebase-memory-mcp': { state: 'warm', pid: 4242, rssBytes: 33_000_000, toolCalls: 12, sessions: 1, adopted: 0 },
      context7: { state: 'cold', pid: null, rssBytes: 0, toolCalls: 0, sessions: 0, adopted: 0 },
    },
    totalRssBytes: 33_000_000,
    warmChildren: 1,
  };
  const ledger = buildMemoryLedger({ processMemory: { rss: 100 }, pools: { mcpGateway } });
  assert.deepEqual(ledger.pools.mcpGateway, mcpGateway);
});

test('pools.mcpGateway zeroed shape (gateway unreachable) still passes through, never throws', () => {
  const mcpGateway = { reachable: false, servers: {}, totalRssBytes: 0, warmChildren: 0 };
  const ledger = buildMemoryLedger({ processMemory: { rss: 100 }, pools: { mcpGateway } });
  assert.deepEqual(ledger.pools.mcpGateway, mcpGateway);
});

test('caches.historyWindow rides the same generic caches pass-through as terminalSnapshots/exitedTerminalSnapshots', () => {
  const ledger = buildMemoryLedger({
    processMemory: { rss: 100 },
    caches: {
      terminalSnapshots: { bytes: 10, highWaterBytes: 12 },
      exitedTerminalSnapshots: { bytes: 5, highWaterBytes: 6 },
      historyWindow: { bytes: 20, highWaterBytes: 25, entries: 3 },
    },
  });
  assert.equal(ledger.caches.historyWindow.bytes, 20);
  assert.equal(ledger.caches.historyWindow.entries, 3);
  assert.equal(ledger.cacheOwnerBytes, 35, 'historyWindow bytes join the same cacheOwnerBytes sum as the other caches');
});

test('memory ledger clamps impossible overlapping counters instead of going negative', () => {
  const ledger = buildMemoryLedger({
    processMemory: { rss: 100, heapUsed: 80, external: 50, arrayBuffers: 40 },
    caches: { a: { bytes: 60 } },
  });
  assert.equal(ledger.residualNativeBytes, 0);
  assert.equal(ledger.reconciliationDeltaBytes, -30);
  assert.equal(ledger.reconciliationOverageBytes, 30);
  assert.equal(ledger.reconciliationStatus, 'sampling-skew');
  assert.equal(ledger.processTreeRssBytes, 100);
  assert.equal(ledger.unattributedTreeRssBytes, 0);
});

test('footprints absent -> tree/known/unattributed footprint fields stay null, unattributedTreeRssBytes keeps its RSS-based meaning', () => {
  const ledger = buildMemoryLedger({ processMemory: { rss: 100 } });
  assert.equal(ledger.treeFootprintBytes, null);
  assert.equal(ledger.knownFootprintBytes, null);
  assert.equal(ledger.unattributedTreeFootprintBytes, null);
  assert.equal(ledger.unattributedTreeRssBytes, 0, 'no footprint data supplied -> the RSS-based estimate is still the one in effect');
});

test('footprints.knownFootprintBytes passes through; unattributedTreeFootprintBytes only computes once BOTH tree and known are present', () => {
  const knownOnly = buildMemoryLedger({
    processMemory: { rss: 100 },
    footprints: { knownFootprintBytes: 40 },
  });
  assert.equal(knownOnly.knownFootprintBytes, 40);
  assert.equal(knownOnly.treeFootprintBytes, null);
  assert.equal(knownOnly.unattributedTreeFootprintBytes, null, 'no tree-wide figure to subtract known from yet');
  assert.equal(knownOnly.unattributedTreeRssBytes, 0, 'treeFootprintBytes is null -> RSS-based estimate stays in effect (not superseded)');

  const both = buildMemoryLedger({
    processMemory: { rss: 100 },
    processTreeRssBytes: 500,
    footprints: { treeFootprintBytes: 300, knownFootprintBytes: 120 },
  });
  assert.equal(both.treeFootprintBytes, 300);
  assert.equal(both.knownFootprintBytes, 120);
  assert.equal(both.unattributedTreeFootprintBytes, 180);
  assert.equal(both.unattributedTreeRssBytes, null, 'a real footprint figure supersedes the RSS-based estimate once present');
});
