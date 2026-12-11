'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  computeDevtunnelHosts,
  refusePrimaryPort,
  median,
  minMax,
  summarizeFootprints,
  summarizeLiveCount,
  summarizeWarnEpisodes,
  summarizeReclaims,
  buildHistorySummary,
  readJournalLinesWithinWindow,
} = require('../bin/memory-census');

test('median/minMax handle empty and mixed input without throwing', () => {
  assert.equal(median([]), null);
  assert.equal(median([1, 3, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.deepEqual(minMax([]), { min: null, max: null });
  assert.deepEqual(minMax([5, 1, 3]), { min: 1, max: 5 });
});

test('summarizeFootprints reads main/poolHost footprintMB out of server-memory rows', () => {
  const rows = [
    { at: '2026-08-21 00:00:00', payload: { main: { footprintMB: 100 }, poolHost: { footprintMB: 200 } } },
    { at: '2026-08-21 01:00:00', payload: { main: { footprintMB: 120 }, poolHost: { footprintMB: 240 } } },
    { at: '2026-08-21 02:00:00', payload: { main: { footprintMB: 110 } } }, // no poolHost this sample
  ];
  const summary = summarizeFootprints(rows);
  assert.deepEqual(summary.main, { min: 100, median: 110, max: 120, samples: 3 });
  assert.deepEqual(summary.poolHost, { min: 200, median: 220, max: 240, samples: 2 });
});

test('summarizeFootprints on empty rows returns null stats, not thrown/NaN', () => {
  const summary = summarizeFootprints([]);
  assert.deepEqual(summary.main, { min: null, median: null, max: null, samples: 0 });
  assert.deepEqual(summary.poolHost, { min: null, median: null, max: null, samples: 0 });
});

test('summarizeLiveCount reads host.liveCount off any journal record', () => {
  const journalLines = [
    { event: 'park', host: { liveCount: 9 } },
    { event: 'pressure-trim', host: { liveCount: 7 } },
    { event: 'reclaim', action: 'retire' }, // no host field -- must not throw or count as 0
  ];
  assert.deepEqual(summarizeLiveCount(journalLines), { min: 7, max: 9 });
});

test('summarizeWarnEpisodes groups nearby pressure-trim/reason=warn records into episodes', () => {
  const base = Date.parse('2026-08-21T00:00:00.000Z');
  const iso = (offsetMs) => new Date(base + offsetMs).toISOString();
  const journalLines = [
    { event: 'pressure-trim', at: iso(0) },
    { event: 'pressure-trim', at: iso(2 * 60_000) }, // +2min, same episode (<=10min gap)
    { event: 'park', reason: 'warn', at: iso(5 * 60_000) }, // +5min, same episode
    { event: 'pressure-trim', at: iso(60 * 60_000) }, // +60min later -> new episode
    { event: 'reclaim', action: 'trim', at: iso(61 * 60_000) }, // reclaim events are NOT warn signals
  ];
  const summary = summarizeWarnEpisodes(journalLines);
  assert.equal(summary.episodeCount, 2);
  assert.ok(summary.totalWarnMinutes >= 5, `expected >=5 warn minutes, got ${summary.totalWarnMinutes}`);
  assert.match(summary.source, /pressure-trim/);
});

test('summarizeWarnEpisodes with no matching records returns zeroed, stated-source output', () => {
  const summary = summarizeWarnEpisodes([{ event: 'reclaim', action: 'trim' }]);
  assert.deepEqual(summary, {
    episodeCount: 0,
    totalWarnMinutes: 0,
    source: 'park-journal: pressure-trim + reason=warn park/would-park records',
  });
});

test('summarizeReclaims counts + medians reclaim records by action', () => {
  const journalLines = [
    { event: 'reclaim', action: 'retire', before: { footprintMB: 300 }, after: { footprintMB: 298 } }, // delta 2
    { event: 'reclaim', action: 'retire', before: { footprintMB: 300 }, after: { footprintMB: 200 } }, // delta 100
    { event: 'reclaim', action: 'trim', before: { footprintMB: 300 }, after: { footprintMB: 295 } }, // delta 5
    { event: 'park', reason: 'warn' }, // not a reclaim record
    { event: 'reclaim', action: 'retire', before: { footprintMB: 300 }, after: null }, // unmeasurable, excluded
  ];
  const summary = summarizeReclaims(journalLines);
  assert.equal(summary.retire.count, 2);
  assert.equal(summary.retire.medianDeltaMB, 51);
  assert.equal(summary.trim.count, 1);
  assert.equal(summary.trim.medianDeltaMB, 5);
});

test('buildHistorySummary combines all four summaries from fixture rows/journal lines', () => {
  const rows = [
    { payload: { main: { footprintMB: 300 }, poolHost: { footprintMB: 240 } } },
    { payload: { main: { footprintMB: 320 }, poolHost: { footprintMB: 260 } } },
  ];
  const journalLines = [
    { event: 'pressure-trim', at: '2026-08-21T00:00:00.000Z', host: { liveCount: 9 } },
    { event: 'reclaim', action: 'retire', before: { footprintMB: 320 }, after: { footprintMB: 300 } },
  ];
  const summary = buildHistorySummary({ rows, journalLines, hours: 48 });
  assert.equal(summary.hours, 48);
  assert.equal(summary.footprints.main.max, 320);
  assert.equal(summary.footprints.poolHost.min, 240);
  assert.equal(summary.liveCount.min, 9);
  assert.equal(summary.warnEpisodes.episodeCount, 1);
  assert.equal(summary.reclaims.retire.count, 1);
});

test('readJournalLinesWithinWindow filters by hours and tolerates malformed lines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-census-history-'));
  const filePath = path.join(dir, 'park.jsonl');
  const now = Date.now();
  const recentAt = new Date(now - 60_000).toISOString();
  const oldAt = new Date(now - 60 * 3_600_000).toISOString(); // 60h ago
  fs.writeFileSync(
    filePath,
    [
      JSON.stringify({ event: 'park', at: recentAt }),
      JSON.stringify({ event: 'park', at: oldAt }),
      'not json',
      '',
    ].join('\n'),
  );
  const lines = readJournalLinesWithinWindow(filePath, 48);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].at, recentAt);
});

test('readJournalLinesWithinWindow returns [] for a missing file rather than throwing', () => {
  assert.deepEqual(readJournalLinesWithinWindow('/nonexistent/path/park.jsonl', 48), []);
});

test('--history still refuses primary ports 3456/3457', () => {
  assert.equal(refusePrimaryPort('3456'), true);
  assert.equal(refusePrimaryPort('3457'), true);
  assert.equal(refusePrimaryPort('4599'), false);
});

const devtunnelRows = [
  { pid: 10, ppid: 2177, command: 'devtunnel host -p 1', etime: '01:00' },
  { pid: 11, ppid: 2177, command: 'devtunnel host -p 2', etime: '01:00' },
  { pid: 12, ppid: 4242, command: 'devtunnel host -p 3', etime: '01:00' },
];

test('a ppid-2177 devtunnel host counts as orphaned when the set holds 2177', () => {
  assert.equal(computeDevtunnelHosts(devtunnelRows, new Set([1, 2177])).devtunnelOrphans, 1);
  assert.equal(computeDevtunnelHosts(devtunnelRows, new Set([1])).devtunnelOrphans, 0);
  assert.equal(computeDevtunnelHosts(devtunnelRows, new Set([1])).devtunnelHostsCount, 3);
});
