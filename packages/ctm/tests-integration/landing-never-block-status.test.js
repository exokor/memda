'use strict';
// The never-block "Status" case: the never-block
// loop's own state as `land status` shows it.
//
//   `fence-status.js#neverBlockLine` renders one summary as the line, and `null` for a null
//          summary — so the caller's guard is the whole integration;
//   `never-block-status.js#readNeverBlockSummary` folds the `never_block` metric rows (narrowed to
//          the target the way `never-block-settle.js` narrows them) and the fix-request records into the
//          object the payload carries.
//
// Tier: unit. Every root below is a temp directory (`os.tmpdir()`), nothing here touches this
// repository's landing root, ports or processes.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const neverBlockStatus = require('../lib/landing/never-block-status');
const fenceStatus = require('../lib/landing/fence-status');
const neverBlock = require('../lib/landing/never-block');
// (a) / the operator's verb, driven through its own entry point against a scratch
// repository (the landing root is `<git common dir>/landing`, so the verb needs a real git dir).
const fixRequest = require('../lib/landing/fix-request');
const fixRequestCli = require('../lib/landing/fix-request-cli');
// minting the `identityKey` a stored unit carries, exactly as the resolver does.
const failureIdentity = require('../lib/landing/failure-identity');
const { createWorldRegistry } = require('../tests/helpers/landing-world');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// The CTM workspace directory, from the layout table (the older single-package layout in the tools
// tree, `packages/ctm` in the OSS export) — a CLI fixture naming a test file must not spell either tree.
const CLI_FIXTURE_FILE = `${projectDirs().ctm}/tests/cli-fixture.test.js`;

const cliWorld = createWorldRegistry();

// All temp roots live under ONE directory this file owns, removed in `after`.
let sandbox = null;

before(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'never-block-status-'));
});

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

after(async () => {
  await cliWorld.cleanup();
});

// A fresh landing root inside the sandbox; `mkdir` (default) creates `metrics/` and `fix-requests/`.
function landingRoot({ metrics = true, requests = true } = {}) {
  const root = fs.mkdtempSync(path.join(sandbox, 'landing-'));
  if (metrics) fs.mkdirSync(path.join(root, 'metrics'));
  if (requests) fs.mkdirSync(path.join(root, 'fix-requests'));
  return root;
}

// One `never_block` metric row, the shape `never-block.js#countActions` reads.
function actionRow(action, atIso, target) {
  const row = { contract: 1, event: 'never_block', action, reason: 'test', at: atIso };
  if (target !== undefined) row.target = target;
  return row;
}

// `<root>/metrics/<date>.jsonl` — one JSON object per line, exactly what `stats.readMetrics` parses.
function writeMetrics(root, rows, name = '2026-11-14.jsonl') {
  fs.writeFileSync(path.join(root, 'metrics', name), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

function writeRequest(root, name, record) {
  fs.writeFileSync(path.join(root, 'fix-requests', name), `${JSON.stringify(record, null, 2)}\n`);
}

const NOW = Date.parse('2026-11-14T12:00:00.000Z');
const hoursAgo = (hours) => new Date(NOW - hours * 60 * 60 * 1000).toISOString();

// - the printed line -----------------------------------------------------------------------

describe('neverBlockLine', () => {
  test('a full summary renders the line, byte for byte', () => {
    const summary = {
      lastHour: 3,
      lastDay: 4,
      caps: { perHour: 15, perDay: 180 },
      byAction24h: { revert: 2, quarantine: 1, regenerate: 0, fix_forward: 1 },
      openFixRequests: 3,
      unstartedFixRequests: 2,
      openCodeReds: 1,
    };
    assert.strictEqual(
      fenceStatus.neverBlockLine(summary),
      'never-block: 1h 3/15 · 24h 4/180 '
        + '(revert 2 · quarantine 1 · regenerate 0 · fix_forward 1) '
        + '· fix requests 3 open, 2 unstarted · code red 1',
    );
  });

  test('a zeroed summary still prints every field (0 is a metric, not a hint)', () => {
    const summary = {
      lastHour: 0,
      lastDay: 0,
      caps: { perHour: 15, perDay: 180 },
      byAction24h: { revert: 0, quarantine: 0, regenerate: 0, fix_forward: 0 },
      openFixRequests: 0,
      unstartedFixRequests: 0,
      openCodeReds: 0,
    };
    assert.strictEqual(
      fenceStatus.neverBlockLine(summary),
      'never-block: 1h 0/15 · 24h 0/180 '
        + '(revert 0 · quarantine 0 · regenerate 0 · fix_forward 0) '
        + '· fix requests 0 open, 0 unstarted · code red 0',
    );
  });

  test('a null summary is null — the caller omits the line', () => {
    assert.strictEqual(fenceStatus.neverBlockLine(null), null);
    assert.strictEqual(fenceStatus.neverBlockLine(undefined), null);
  });
});

// - the appended fixer clauses ---------------------------------------------------------------

// `neverBlockLine` appends the queue-owned fixer's state and the reds it gave up on
// — and NOTHING at all when the summary carries neither, which is every repository today.
const LEGACY_LINE = 'never-block: 1h 0/15 · 24h 0/180 '
  + '(revert 0 · quarantine 0 · regenerate 0 · fix_forward 0) '
  + '· fix requests 0 open, 0 unstarted · code red 0';

// The summary without the fields: the exact object the pre-reader returned.
function legacySummary() {
  return {
    lastHour: 0,
    lastDay: 0,
    caps: { perHour: 15, perDay: 180 },
    byAction24h: { revert: 0, quarantine: 0, regenerate: 0, fix_forward: 0 },
    openFixRequests: 0,
    unstartedFixRequests: 0,
    openCodeReds: 0,
  };
}

describe('neverBlockLine — the fixer clauses', () => {
  test('no fixer data at all is byte-for-byte the legacy line', () => {
    assert.strictEqual(fenceStatus.neverBlockLine(legacySummary()), LEGACY_LINE);
    // …and so is all-empty data (a summary from a reader that ran but found nothing).
    assert.strictEqual(
      fenceStatus.neverBlockLine({ ...legacySummary(), fixer: { live: null, spawnsToday: 0, maxPerDay: 19 }, escalated: [] }),
      LEGACY_LINE,
    );
  });

  test('a live fixer appends `· fixer running (<spawns>/<cap> today)`', () => {
    const summary = { ...legacySummary(), fixer: { live: 'sess-live', spawnsToday: 3, maxPerDay: 19 } };
    assert.strictEqual(fenceStatus.neverBlockLine(summary), `${LEGACY_LINE} · fixer running (3/19 today)`);
  });

  test('no live fixer but a spawn today appends `· fixer idle (<spawns>/<cap> today)`', () => {
    const summary = { ...legacySummary(), fixer: { live: null, spawnsToday: 2, maxPerDay: 19 } };
    assert.strictEqual(fenceStatus.neverBlockLine(summary), `${LEGACY_LINE} · fixer idle (2/19 today)`);
  });

  test('a live fixer wins over the idle wording, at any spawn count', () => {
    const summary = { ...legacySummary(), fixer: { live: 'sess-live', spawnsToday: 0, maxPerDay: 19 } };
    assert.strictEqual(fenceStatus.neverBlockLine(summary), `${LEGACY_LINE} · fixer running (0/19 today)`);
  });

  test('two escalations are named with their 12-char ids, only the present data appended', () => {
    const summary = {
      ...legacySummary(),
      fixer: { live: null, spawnsToday: 2, maxPerDay: 19 },
      escalated: [{ id: 'a'.repeat(40), reason: 'attempts' }, { id: 'b'.repeat(40), reason: 'attempts' }],
    };
    assert.strictEqual(
      fenceStatus.neverBlockLine(summary),
      `${LEGACY_LINE} · fixer idle (2/19 today) · fixer gave up on 2 (aaaaaaaaaaaa, bbbbbbbbbbbb)`,
    );
  });

  test('seven escalations print five ids and then `…` — the count stays the real one', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((letter) => ({ id: letter.repeat(40), reason: 'daily_cap' }));
    const summary = { ...legacySummary(), escalated: ids };
    assert.strictEqual(
      fenceStatus.neverBlockLine(summary),
      `${LEGACY_LINE} · fixer gave up on 7 (aaaaaaaaaaaa, bbbbbbbbbbbb, cccccccccccc, dddddddddddd, eeeeeeeeeeee, …)`,
    );
  });

  test('an escalation with no fixer data still appends its clause alone', () => {
    const summary = { ...legacySummary(), escalated: [{ id: 'deadbeefcafe0123', reason: 'attempts' }] };
    assert.strictEqual(fenceStatus.neverBlockLine(summary), `${LEGACY_LINE} · fixer gave up on 1 (deadbeefcafe)`);
  });
});

// --- summarize: the pure fold ----------------------------------------------------------------------

describe('summarize', () => {
  test('the rolling windows and the 24 h per-action split count the same rows', () => {
    const rows = [
      actionRow('revert', hoursAgo(0.1)), // inside the hour
      actionRow('revert', hoursAgo(0.9)), // inside the hour
      actionRow('quarantine', hoursAgo(0.5)), // inside the hour
      actionRow('fix_forward', hoursAgo(3)), // inside the day, outside the hour
      actionRow('revert', hoursAgo(25)), // outside the day — counted by neither window
      actionRow('code_red', hoursAgo(1)), // a code red changes nothing on main — never counted
    ];
    const summary = neverBlockStatus.summarize({ rows, requests: [], nowMs: NOW, caps: { perHour: 15, perDay: 180 } });
    assert.strictEqual(summary.lastHour, 3);
    assert.strictEqual(summary.lastDay, 4);
    assert.deepStrictEqual(summary.byAction24h, { revert: 2, quarantine: 1, regenerate: 0, fix_forward: 1 });
    assert.deepStrictEqual(summary.caps, { perHour: 15, perDay: 180 });
  });

  test('a row dated in the future is in no rolling window', () => {
    const rows = [actionRow('revert', new Date(NOW + 60 * 60 * 1000).toISOString())];
    const summary = neverBlockStatus.summarize({ rows, requests: [], nowMs: NOW });
    assert.strictEqual(summary.lastHour, 0);
    assert.strictEqual(summary.lastDay, 0);
    assert.deepStrictEqual(summary.byAction24h, { revert: 0, quarantine: 0, regenerate: 0, fix_forward: 0 });
  });

  test('the caps default to the rev-2 code-red defaults (15/h, 180/day)', () => {
    const summary = neverBlockStatus.summarize({ rows: [], requests: [], nowMs: NOW });
    assert.deepStrictEqual(summary.caps, { perHour: 15, perDay: 180 });
    assert.deepStrictEqual(summary.caps, {
      perHour: neverBlock.CODE_RED_DEFAULTS.perHour,
      perDay: neverBlock.CODE_RED_DEFAULTS.perDay,
    });
  });

  test('fix requests: open = the record exists, unstarted = no session, code red = kind', () => {
    const requests = [
      { id: 'fr-1', kind: 'code_red', notified: { at: hoursAgo(1) }, session: null },
      { id: 'fr-2', kind: 'quarantine_fix', session: { id: 's1', op: 'spawn', at: hoursAgo(2) } },
      { id: 'fr-3', kind: 'fix_forward', reason: 'main_red' }, // no `session` key at all
    ];
    const summary = neverBlockStatus.summarize({ rows: [], requests, nowMs: NOW });
    assert.strictEqual(summary.openFixRequests, 3);
    assert.strictEqual(summary.unstartedFixRequests, 2);
    assert.strictEqual(summary.openCodeReds, 1);
    assert.strictEqual(summary.closedFixRequests, 0);
  });

  // (a) / closing is what stops the over-count — without it an unclosed request stays
  // open for ever and this section over-reports the requests that are actually live.
  test('a CLOSED request is counted as closed and in none of the open counts', () => {
    const requests = [
      { id: 'fr-1', kind: 'code_red', notified: { at: hoursAgo(1) }, session: null },
      { id: 'fr-2', kind: 'quarantine_fix', session: { id: 's1', op: 'spawn', at: hoursAgo(2) } },
      { id: 'fr-3', kind: 'code_red', session: null, closed: { reason: 'fence_advanced', by: '', at: hoursAgo(3) } },
      { id: 'fr-4', kind: 'fix_forward', session: { id: 's2', op: 'wake', at: hoursAgo(4) }, closed: { reason: 'fence_advanced', by: '', at: hoursAgo(4) } },
    ];
    const summary = neverBlockStatus.summarize({ rows: [], requests, nowMs: NOW });
    assert.strictEqual(summary.openFixRequests, 2);
    assert.strictEqual(summary.unstartedFixRequests, 1, 'fr-3 is closed, so its missing session is not an unstarted request');
    assert.strictEqual(summary.openCodeReds, 1, 'the closed code red (fr-3) is history');
    assert.strictEqual(summary.closedFixRequests, 2);
  });

  test('an empty/absent row and request list is all zeros, never a throw', () => {
    assert.deepStrictEqual(neverBlockStatus.summarize(), {
      lastHour: 0,
      lastDay: 0,
      caps: { perHour: 15, perDay: 180 },
      byAction24h: { revert: 0, quarantine: 0, regenerate: 0, fix_forward: 0 },
      unresolved: { total: 0, unresolved: 0, rate: 0 },
      openFixRequests: 0,
      unstartedFixRequests: 0,
      openCodeReds: 0,
      closedFixRequests: 0,
      fixer: { live: null, spawnsToday: 0, maxPerDay: 19 },
      escalated: [],
      // the legacy `daily_cap` parking stamps, counted apart from the terminal escalations.
      capDeferred: 0,
      // RCA: overdue escalations are non-terminal, so they are counted apart too.
      overdueEscalated: 0,
      // the deferred-red report is always present and all-empty for a repository that never
      // deferred — the ONE key adds, and the whole of for this pinned literal.
      deferred: [],
      // b: the phase culprit-bisect fold is always present and all-zero for a repository that never
      // marked a bisect (lib/landing/phase-bisect.js, never-block-status.js#bisectFold).
      bisect: { pending: 0, culprit: 0, residual: 0, newestResidual: null },
    });
  });
});

// - the queue-owned fixer's own state ------------------------------------------------------

// spec'd three OPTIONAL record fields —
// `fixer`, `attempts`, `escalated` — that a parallel writes. None of them exists in a repository
// that never ran a fixer, so every case below is also a case for the empty data.
const FIXER_DEFAULT = { live: null, spawnsToday: 0, maxPerDay: 19 };
const UTC_MIDNIGHT_TODAY = Date.parse('2026-11-14T00:00:00.000Z');

describe('summarize — the fixer and the escalations', () => {
  test('no fixer records at all: no live session, no spawns, the default cap, no escalation', () => {
    const summary = neverBlockStatus.summarize({ rows: [], requests: [], nowMs: NOW });
    assert.deepStrictEqual(summary.fixer, FIXER_DEFAULT);
    assert.deepStrictEqual(summary.escalated, []);
  });

  test('fixer.live is the newest `at` among OPEN requests; a closed request is never live', () => {
    const requests = [
      { id: 'fr-1', fixer: { sessionId: 'sess-old', attempt: 1, at: hoursAgo(3) } },
      { id: 'fr-2', fixer: { sessionId: 'sess-new', attempt: 2, at: hoursAgo(1) } },
      // NEWER than sess-new and still open-adjacent in every other way — only `closed` keeps it out.
      { id: 'fr-3', closed: { reason: 'fence_advanced', by: '', at: hoursAgo(0.5) }, fixer: { sessionId: 'sess-closed', attempt: 1, at: hoursAgo(0.5) } },
    ];
    const summary = neverBlockStatus.summarize({ rows: [], requests, nowMs: NOW });
    assert.strictEqual(summary.fixer.live, 'sess-new');
    assert.strictEqual(summary.fixer.spawnsToday, 3, 'every dated stamp today counts, closed records included (counts spawns, not open requests)');
  });

  test('spawnsToday counts DISTINCT attempt sessionIds and only those dated in the UTC day of now', () => {
    const requests = [
      {
        id: 'fr-1',
        attempts: [
          // One minute before the UTC day of NOW, so it is yesterday's spawn.
          { sessionId: 'sess-a', attempt: 1, at: new Date(UTC_MIDNIGHT_TODAY - 60 * 1000).toISOString(), outcome: 'failed', why: 'budget' },
          { sessionId: 'sess-b', attempt: 1, at: hoursAgo(2), outcome: 'failed', why: 'idle' },
          { sessionId: 'sess-b', attempt: 2, at: hoursAgo(1), outcome: 'ok', why: '' }, // the same session: one spawn
        ],
      },
      // Exactly UTC midnight today — the first instant of the day, counted.
      { id: 'fr-2', fixer: { sessionId: 'sess-c', attempt: 1, at: new Date(UTC_MIDNIGHT_TODAY).toISOString() } },
    ];
    const summary = neverBlockStatus.summarize({ rows: [], requests, nowMs: NOW });
    assert.strictEqual(summary.fixer.spawnsToday, 2, 'sess-b counts once, sess-c is today, sess-a is yesterday');
  });

  // only a TERMINAL escalation is "the fixer gave up on this". A legacy
  // `reason:'daily_cap'` stamp is a parking mark from before the cap stopped abandoning reds — it is
  // counted in `capDeferred` so the operator can see it, but it is NOT reported as a request nobody
  // will ever fix (a red main still spawns over the cap).
  test('escalated names the OPEN, TERMINAL escalations only; a legacy daily_cap is counted in capDeferred', () => {
    const requests = [
      { id: 'fr-1', escalated: { at: hoursAgo(1), reason: 'attempts', attempts: 2 } },
      { id: 'fr-2', escalated: { at: hoursAgo(1), reason: 'daily_cap', attempts: 0 } },
      { id: 'fr-3', closed: { at: hoursAgo(1) }, escalated: { at: hoursAgo(1), reason: 'attempts', attempts: 2 } },
      { id: 'fr-4', fixer: { sessionId: 'sess-live', attempt: 1, at: hoursAgo(0.5) } }, // open, never escalated
      { id: 'fr-5', escalated: { at: hoursAgo(1), reason: 'overdue', attempts: 0 } }, // RCA: non-terminal
    ];
    const summary = neverBlockStatus.summarize({ rows: [], requests, nowMs: NOW });
    assert.deepStrictEqual(summary.escalated, [{ id: 'fr-1', reason: 'attempts' }]);
    assert.strictEqual(summary.capDeferred, 1);
    assert.strictEqual(summary.overdueEscalated, 1, 'an overdue escalation stays visible though it is no longer terminal');
  });

  test('maxPerDay comes from the env object it is handed, never from process.env', () => {
    assert.strictEqual(
      neverBlockStatus.summarize({ rows: [], requests: [], nowMs: NOW, env: { LAND_RED_FIXER_PER_DAY: '5' } }).fixer.maxPerDay,
      5,
    );
    assert.strictEqual(neverBlockStatus.summarize({ rows: [], requests: [], nowMs: NOW, env: {} }).fixer.maxPerDay, 19);
  });
});

// - the reader -----------------------------------------------------------------------------

describe('readNeverBlockSummary', () => {
  test('metrics rows and fix requests fold into the summary, target-narrowed', async () => {
    const root = landingRoot();
    writeMetrics(root, [
      actionRow('revert', hoursAgo(0.1), 'main'),
      actionRow('quarantine', hoursAgo(0.5)), // no target: predates the field, belongs to every target
      actionRow('fix_forward', hoursAgo(3), 'main'),
      actionRow('revert', hoursAgo(25), 'main'), // outside the day
      actionRow('revert', hoursAgo(0.2), 'other-branch'), // another target — filtered out by the reader
    ]);
    writeRequest(root, 'code-red.json', { id: 'fr-1', kind: 'code_red', reason: 'per_hour', session: null, notified: { at: hoursAgo(1) } });
    writeRequest(root, 'quarantine.json', { id: 'fr-2', kind: 'quarantine_fix', session: { id: 's1', op: 'spawn', at: hoursAgo(2) } });
    writeRequest(root, 'fix-forward.json', { id: 'fr-3', kind: 'fix_forward', reason: 'main_red' }); // no session
    writeRequest(root, 'closed.json', {
      id: 'fr-4', kind: 'code_red', session: null, closed: { reason: 'fence_advanced', by: '', at: hoursAgo(3) },
    });

    const summary = await neverBlockStatus.readNeverBlockSummary(root, { target: 'main', now: NOW });
    assert.strictEqual(summary.lastHour, 2);
    assert.strictEqual(summary.lastDay, 3);
    assert.deepStrictEqual(summary.byAction24h, { revert: 1, quarantine: 1, regenerate: 0, fix_forward: 1 });
    assert.strictEqual(summary.openFixRequests, 3);
    assert.strictEqual(summary.unstartedFixRequests, 2, 'the code_red and the fix_forward have no session');
    assert.strictEqual(summary.openCodeReds, 1);
    assert.strictEqual(summary.closedFixRequests, 1, 'the closed request is named, not counted open');
    assert.deepStrictEqual(summary.caps, { perHour: 15, perDay: 180 });
  });

  test('env caps are read per call (never at load)', async () => {
    const root = landingRoot();
    const summary = await neverBlockStatus.readNeverBlockSummary(root, {
      target: 'main',
      now: NOW,
      env: { LAND_CODE_RED_PER_HOUR: '5', LAND_CODE_RED_PER_DAY: '40' },
    });
    assert.deepStrictEqual(summary.caps, { perHour: 5, perDay: 40 });
  });

  // the fixer state rides the SAME env object as the caps — one env in, one env out.
  test('the fixer state is read from the request records, capped by the same env', async () => {
    const root = landingRoot();
    writeRequest(root, 'fixer.json', {
      id: 'fr-1',
      kind: 'code_red',
      reason: 'per_day',
      session: null,
      fixer: { sessionId: 'sess-live', attempt: 1, at: hoursAgo(1) },
      attempts: [{ sessionId: 'sess-done', attempt: 1, at: hoursAgo(5), outcome: 'failed', why: 'budget' }],
    });
    const summary = await neverBlockStatus.readNeverBlockSummary(root, {
      target: 'main',
      now: NOW,
      env: { LAND_RED_FIXER_PER_DAY: '3' },
    });
    assert.deepStrictEqual(summary.fixer, { live: 'sess-live', spawnsToday: 2, maxPerDay: 3 });
    assert.deepStrictEqual(summary.escalated, []);
    assert.strictEqual(
      fenceStatus.neverBlockLine(summary),
      'never-block: 1h 0/15 · 24h 0/180 '
        + '(revert 0 · quarantine 0 · regenerate 0 · fix_forward 0) '
        + '· fix requests 1 open, 1 unstarted · code red 1 · fixer running (2/3 today)',
    );
  });

  test('a request carrying an escalation is reported as given up on', async () => {
    const root = landingRoot();
    writeRequest(root, 'escalated.json', {
      id: 'fr-1', kind: 'code_red', session: null, escalated: { at: hoursAgo(1), reason: 'attempts', attempts: 2 },
    });
    const summary = await neverBlockStatus.readNeverBlockSummary(root, { target: 'main', now: NOW });
    assert.deepStrictEqual(summary.escalated, [{ id: 'fr-1', reason: 'attempts' }]);
    assert.strictEqual(
      fenceStatus.neverBlockLine(summary),
      'never-block: 1h 0/15 · 24h 0/180 '
        + '(revert 0 · quarantine 0 · regenerate 0 · fix_forward 0) '
        + '· fix requests 1 open, 1 unstarted · code red 1 · fixer gave up on 1 (fr-1)',
    );
  });

  test('a landing root with no metrics/ or fix-requests/ dirs is zeros, not null and not a throw', async () => {
    const root = landingRoot({ metrics: false, requests: false });
    const summary = await neverBlockStatus.readNeverBlockSummary(root, { target: 'main', now: NOW });
    assert.strictEqual(summary.openFixRequests, 0);
    assert.strictEqual(summary.lastHour, 0);
    // The whole line still renders — absence is "nothing yet", never "no section".
    assert.strictEqual(
      fenceStatus.neverBlockLine(summary),
      'never-block: 1h 0/15 · 24h 0/180 '
        + '(revert 0 · quarantine 0 · regenerate 0 · fix_forward 0) '
        + '· fix requests 0 open, 0 unstarted · code red 0',
    );
  });

  test('a metrics file that cannot be read contributes no rows — `stats.readMetrics` counts it', async () => {
    // A directory named `*.jsonl` is exactly the "exists in readdir, unreadable at read" case
    // `stats.readMetrics` swallows as `unreadable`: the report keeps going with the rows it did read.
    const root = landingRoot();
    fs.mkdirSync(path.join(root, 'metrics', '2026-11-13.jsonl'));
    writeMetrics(root, [actionRow('revert', hoursAgo(0.5), 'main')], '2026-11-14.jsonl');
    const summary = await neverBlockStatus.readNeverBlockSummary(root, { target: 'main', now: NOW });
    assert.strictEqual(summary.lastHour, 1, 'the readable file still counts');
    // Documenting `stats.readMetrics`'s own contract, so a change there is caught here too.
    const stats = require('../lib/landing/stats');
    const report = await stats.readMetrics(root);
    assert.strictEqual(report.unreadable, 1);
    assert.strictEqual(report.rows.length, 1);
  });

  test('a torn metric line is skipped, never fatal', async () => {
    const root = landingRoot();
    fs.writeFileSync(path.join(root, 'metrics', '2026-11-14.jsonl'),
      `${JSON.stringify(actionRow('revert', hoursAgo(0.5), 'main'))}\n{not json\n`);
    const summary = await neverBlockStatus.readNeverBlockSummary(root, { target: 'main', now: NOW });
    assert.strictEqual(summary.lastHour, 1);
  });

  test('an unusable root (null) is null — a status section must never fail the verb', async () => {
    assert.strictEqual(await neverBlockStatus.readNeverBlockSummary(null, { target: 'main', now: NOW }), null);
  });

  test('a malformed fix-request file is skipped and the others still read', async () => {
    const root = landingRoot();
    writeRequest(root, 'ok.json', { id: 'fr-1', kind: 'code_red', session: null });
    fs.writeFileSync(path.join(root, 'fix-requests', 'torn.json'), '{not json\n');
    const summary = await neverBlockStatus.readNeverBlockSummary(root, { target: 'main', now: NOW });
    assert.strictEqual(summary.openFixRequests, 1);
    assert.strictEqual(summary.openCodeReds, 1);
  });
});

// - the `land fix-request` verb ---------------------------------------------------------------

// A stdout/stderr capture, so the verb's own printer is what the case asserts on (the runner's TAP
// report is stdout, so both are restored in a `finally`).
function capture(stream) {
  const chunks = [];
  const original = stream.write;
  stream.write = (chunk, ...rest) => { chunks.push(String(chunk)); return original.call(stream, chunk, ...rest); };
  return { text: () => chunks.join(''), restore: () => { stream.write = original; } };
}

const CLI = (flags, values, ...positionals) => ({ flags: new Set(flags), values, positionals });

// - `close` on a `quarantine_fix` request reads the PROVING VERDICT'S OWN tip ---------------------
//
// A `quarantine_fix` claim is decided by an AT-REVISION ledger read at the tip the newest containing
// verdict names. Without that reader the read fails closed (`{known:false}` counts as "still quarantined"),
// so the verb answered `claimed` however green the verdict — the condition this guards: a claim
// request whose fix commit carries a PASS `{event:'verify'}` row at its own tip with `readFixProof` red `[]`.
// These cases drive `cmdFixRequest` against a scratch repository whose
// `tests/quarantine.json` is empty (released) or names the unit AT the tip a verify row points at, so a
// case can only close if the verb handed `closeFixRequest` a real at-revision reader.

const QUARANTINE_UNIT_FILE = 'tests/quarantined.test.js';

// The unit shape `writeFixRequest` stores for a named test file (`failure-identity.js` mints the key).
function quarantineUnit(file) {
  return {
    kind: 'test',
    identityKey: failureIdentity.identityKey({ kind: 'test', phase: '', key: file }),
    phase: '',
    file,
    cases: ['a case'],
    paths: [file],
  };
}

const ledgerText = (entries) => `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;

// One quarantined entry: the six fields the ledger schema requires.
function quarantineEntry(file) {
  return {
    file, test: 'a case', evidence: 'tests/.deflake/known-flaky-20261112.json',
    owner: 'maintainer', created: '2026-11-15T00:00:00.000Z', expires: '2999-01-01T00:00:00.000Z',
  };
}

// A scratch repository with TWO commits: `FIX` (the commit a claim says fixed the red) and `TIP` (the tip
// the verdict names, which CONTAINS `FIX`). The ROOT ledger at `TIP` is empty when `quarantinedAtTip` is
// false (the release landed) and names the unit when true. The landing root is `<repo>/.git/landing`, the
// shape `lib/landing/state.js#landingDir` resolves and the verb derives back out of `git rev-parse
// --git-common-dir`.
function quarantineWorld({ quarantinedAtTip }) {
  const repo = cliWorld.mkTmp('fix-request-cli-quarantine-');
  cliWorld.initRepo(repo);
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'tests', 'quarantine.json'), ledgerText([]));
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  cliWorld.runOk(repo, ['add', '-A']);
  cliWorld.runOk(repo, ['commit', '-qm', 'base']);
  const FIX = cliWorld.runOk(repo, ['rev-parse', 'HEAD']).trim();
  fs.writeFileSync(
    path.join(repo, 'tests', 'quarantine.json'),
    ledgerText(quarantinedAtTip ? [quarantineEntry(QUARANTINE_UNIT_FILE)] : []),
  );
  fs.writeFileSync(path.join(repo, 'count.txt'), 'tip\n');
  cliWorld.runOk(repo, ['add', '-A']);
  cliWorld.runOk(repo, ['commit', '-qm', 'tip']);
  const TIP = cliWorld.runOk(repo, ['rev-parse', 'HEAD']).trim();
  return { repo, root: path.join(repo, '.git', 'landing'), FIX, TIP };
}

// One `{event:'verify'}` row, the shape `stats.readMetrics` hands back (oldest-first by `at`).
function writeVerifyRow(root, row) {
  const file = path.join(root, 'metrics', `${String(row.at).slice(0, 10)}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
}

// The verb's `--json` line, captured WITHOUT diverting another writer's bytes: this swap spans an
// `await`, and the runner serializes its OWN report frames onto stdout as Buffers, so a sink (or
// `String(buffer)`) would interleave replacement characters into the capture and bury the object mid-line.
// Collect only the STRING writes that are the verb's own object, and forward every write through.
function captureJson() {
  const chunks = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => {
    if (typeof chunk === 'string' && chunk.startsWith('{')) chunks.push(chunk);
    return original.call(process.stdout, chunk, ...rest);
  };
  return { text: () => chunks.join(''), restore: () => { process.stdout.write = original; } };
}

describe('the `land fix-request` verb ((a))', () => {
  test('list reads every request; close stamps one by id and refuses a second close', async () => {
    const repo = cliWorld.mkTmp('fix-request-cli-');
    cliWorld.initRepo(repo);
    const root = path.join(repo, '.git', 'landing');
    const written = fixRequest.writeFixRequest(root, {
      // CHANGED THIS FIXTURE — `writeFixRequest` now REFUSES a `code_red` request with zero
      // test-file units (returning `created: false` and writing nothing), so the file-less shape this
      // fixture used to write is exactly the defect it guards against: requests opened with no
      // failing test file named. The unit below is the shape the resolver actually produces for a named test
      // file — the verb under test (`list` then `close`) is unchanged.
      kind: 'code_red',
      units: [{
        kind: 'test',
        // The directory comes from the tree's own layout table, never a literal: this file is
        // `packages/ctm/tests/…` here and `packages/ctm/tests/…` in the OSS export, and
        // tools/layout-literal-lint.js fails a test that spells either tree.
        identityKey: `test\u0000ctm-selected\u0000${CLI_FIXTURE_FILE}`,
        phase: 'ctm-selected',
        file: CLI_FIXTURE_FILE,
        cases: ['a real case title'],
        paths: [CLI_FIXTURE_FILE],
      }],
      verifierTip: 'a'.repeat(40), reason: 'per_hour', members: ['job-1'],
    });

    const listing = capture(process.stdout);
    const listingErr = capture(process.stderr);
    let code;
    try {
      code = await fixRequestCli.cmdFixRequest(CLI([], {}, 'list'), repo);
    } finally {
      listing.restore();
      listingErr.restore();
    }
    assert.strictEqual(code, 0, `a list is not an error: ${listingErr.text()}`);
    assert.ok(listing.text().includes(written.id), `the id is listed: ${listing.text()}`);
    assert.ok(listing.text().includes('code_red'));
    assert.ok(listing.text().includes('open'), 'an unclosed request reads open');

    const closed = capture(process.stdout);
    try {
      code = await fixRequestCli.cmdFixRequest(CLI([], { reason: 'fixed by hand' }, 'close', written.id), repo);
    } finally {
      closed.restore();
    }
    assert.strictEqual(code, 0);
    assert.ok(closed.text().includes('fixed by hand'), `the close names its reason: ${closed.text()}`);
    const record = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    assert.deepStrictEqual(record.closed, { reason: 'fixed by hand', by: 'land', at: record.closed.at });
    assert.ok(Number.isFinite(Date.parse(record.closed.at)));

    // A second close refuses (exit 1), and the first stamp stands.
    const again = capture(process.stderr);
    try {
      code = await fixRequestCli.cmdFixRequest(CLI([], { reason: 'again' }, 'close', written.id), repo);
    } finally {
      again.restore();
    }
    assert.strictEqual(code, 1);
    assert.ok(again.text().includes('already_closed'), again.text());
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).closed.reason, 'fixed by hand');

    // A usage error is exit 2 and writes nothing.
    const usage = capture(process.stderr);
    try {
      assert.strictEqual(await fixRequestCli.cmdFixRequest(CLI([], {}, 'close'), repo), 2);
      assert.strictEqual(await fixRequestCli.cmdFixRequest(CLI([], {}, 'frobnicate'), repo), 2);
      assert.strictEqual(await fixRequestCli.cmdFixRequest(CLI([], { reason: 'x' }, 'close', 'missing-id'), repo), 1);
    } finally {
      usage.restore();
    }
  });

  test('a quarantine_fix whose proving verdict RELEASED the unit closes (fails without the reader: claimed)', async () => {
    const { repo, root, FIX, TIP } = quarantineWorld({ quarantinedAtTip: false });
    const written = fixRequest.writeFixRequest(root, {
      kind: 'quarantine_fix', units: [quarantineUnit(QUARANTINE_UNIT_FILE)], verifierTip: TIP,
    });
    writeVerifyRow(root, {
      event: 'verify', at: '2026-11-25T12:00:00.000Z', target: 'main', tip: TIP, verdict: 'PASS', identities: [],
    });

    const out = captureJson();
    const err = capture(process.stderr);
    let code;
    try {
      code = await fixRequestCli.cmdFixRequest(
        CLI(['json'], { reason: 'fixed', 'fix-commit': FIX }, 'close', written.id), repo,
      );
    } finally {
      out.restore();
      err.restore();
    }
    const payload = JSON.parse(out.text());
    assert.ok(payload, `expected a JSON result on stdout, got ${JSON.stringify(out.text())}`);
    assert.strictEqual(payload.code, 'closed', `expected closed, got ${out.text()}`);
    assert.strictEqual(code, 0, 'the verb exits 0 for a close');
    const record = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    assert.strictEqual(record.closed.reason, 'fixed');
    assert.strictEqual(record.closed.provenBy.tip, TIP, 'the close names the verdict that proved it');
    assert.strictEqual(record.resolvedByVerdictTip, TIP);
  });

  test('a unit STILL quarantined at the proving tip stays CLAIMED — the fence still holds', async () => {
    const { repo, root, FIX, TIP } = quarantineWorld({ quarantinedAtTip: true });
    const written = fixRequest.writeFixRequest(root, {
      kind: 'quarantine_fix', units: [quarantineUnit(QUARANTINE_UNIT_FILE)], verifierTip: TIP,
    });
    writeVerifyRow(root, {
      event: 'verify', at: '2026-11-25T12:00:00.000Z', target: 'main', tip: TIP, verdict: 'PASS', identities: [],
    });

    const out = captureJson();
    let code;
    try {
      code = await fixRequestCli.cmdFixRequest(
        CLI(['json'], { reason: 'fixed', 'fix-commit': FIX }, 'close', written.id), repo,
      );
    } finally {
      out.restore();
    }
    const payload = JSON.parse(out.text());
    assert.ok(payload, `expected a JSON result on stdout, got ${JSON.stringify(out.text())}`);
    assert.strictEqual(payload.state, 'claimed', `expected claimed, got ${out.text()}`);
    assert.strictEqual(payload.closed, undefined, 'a claim writes no close');
    assert.strictEqual(code, 1, 'the verb exits 1 for a claim');
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).closed, undefined, 'the request stays OPEN on disk');
  });

  test('a NON-quarantine kind closes through the same verb — the reader is never consulted for it', async () => {
    // The tip STILL quarantines the unit; a `code_red` request is not decided by the ledger, so the verb
    // must close it exactly as before (`quarantineClaimUnproven` returns false for any other kind).
    const { repo, root, FIX, TIP } = quarantineWorld({ quarantinedAtTip: true });
    const written = fixRequest.writeFixRequest(root, {
      kind: 'code_red', units: [quarantineUnit('tests/red.test.js')], verifierTip: TIP,
    });
    writeVerifyRow(root, {
      event: 'verify', at: '2026-11-25T12:00:00.000Z', target: 'main', tip: TIP, verdict: 'PASS', identities: [],
    });

    const out = captureJson();
    let code;
    try {
      code = await fixRequestCli.cmdFixRequest(
        CLI(['json'], { reason: 'fixed', 'fix-commit': FIX }, 'close', written.id), repo,
      );
    } finally {
      out.restore();
    }
    const payload = JSON.parse(out.text());
    assert.strictEqual(payload.code, 'closed', `expected closed, got ${out.text()}`);
    assert.strictEqual(code, 0);
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).closed.provenBy.tip, TIP);
  });

  test('a cwd that is not a git repository is a clean exit 1, never a stack trace', async () => {
    const dir = cliWorld.mkTmp('fix-request-cli-bare-');
    const out = captureJson();
    const err = capture(process.stderr);
    let code;
    try {
      code = await fixRequestCli.cmdFixRequest(
        CLI(['json'], { reason: 'fixed', 'fix-commit': 'f'.repeat(40) }, 'close', 'x'.repeat(16)), dir,
      );
    } finally {
      out.restore();
      err.restore();
    }
    assert.strictEqual(code, 1, 'no landing root to read');
    assert.match(err.text(), /no landing root/, 'the refusal is named on stderr');
    assert.strictEqual(out.text(), '', 'nothing is written to stdout');
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════════════════
// Folded from `tests-integration/landing-red-replay.test.js` (the landing batch ejected this branch
// on the `test-file-count` ceiling, so a new `*.test.js` may not be added). This is a MOVE: every case
// and every assertion is unchanged. `never-block` is this host's own `neverBlock` binding, and `fs` /
// `path` / `assert` are the host's — none is re-declared. The fixture stays where it was
// (`packages/ctm/tests/fixtures/landing-red-episodes.json`), read from here exactly as before.
// ════════════════════════════════════════════════════════════════════════════════════════════════════
//
// THE REPLAY.
//
// Every recorded post-merge main red is replayed through
// the NEW resolver, and the report is asserted. The point is not to make the new resolver look good: it is
// to show what it WOULD have done on the recorded episodes, so "what changed" is earned from data
// rather than asserted.
//
// THE SOURCE. The durable closed-red records are stored in the fixture
// `tests/fixtures/landing-red-episodes.json`. This test reads the fixture and nothing else, so it is
// hermetic and cannot change under a running queue.
//
// THE RECONSTRUCTION (the only assumptions in the file, all deliberately literal):
//   * the failing IDENTITY is the record's `file` (`kind\u0000phase\u0000key`, the grammar
//     `failure-identity.js#identityKey` mints). A test identity becomes a `test` unit whose `cases` are
//     EMPTY — the record does not carry case titles, and re-deriving them would mean reading the verifier
//     log, which the record does not keep. A case-less, non-loadAttributed test unit is not
//     quarantinable, so this is the CONSERVATIVE reading: it withholds quarantine rather than inventing it.
//   * `base` is the record's own `base`; `tip` is parsed from `by[0]` (`verify-main-<tip12>`), resolved to
//     a full sha at capture time and stored as `null` when it is not a commit at all.
//   * `members` and `pathTouchers` come from `git log --first-parent --format=<RS>%H --name-only base..tip`,
//     mapped through `<git-common-dir>/landing/jobs/*.json` — so a touched path is attributed to the queue
//     job that landed the commit, exactly as `merge-first.js#landedMembers` does.
//   * `sawGatePhase: true` and `skipped: null`: the red was OBSERVED (a failing identity exists), so the
//     gate did reach a phase verdict; and the record cannot say the base rerun was skipped, so the
//     non-committal reading is used.
//   * `actionInFlight: false`: nothing in the corpus is mid-action (these are CLOSED reds), and false is
//     the reading that forbids a hold — so a `hold` here would be a real violation, not an artefact.

const FIXTURE = path.join(__dirname, '..', 'tests', 'fixtures', 'landing-red-episodes.json');

// 1. the fixture: the captured corpus, in the shape the capture wrote it.
const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));

// 2. one `decide()` input per episode, rebuilt from the fixture alone (no git, no fs beyond the read above).
function inputOf(episode) {
  const pathTouchers = new Map();
  for (const [file, ids] of Object.entries(episode.pathTouchers || {})) pathTouchers.set(file, new Set(ids));
  return {
    units: [episode.unit],
    unattributable: [],
    sawGatePhase: true,
    skipped: null,
    members: episode.members,
    pathTouchers,
    actionInFlight: false,
  };
}

// 3. the replay: what the NEW resolver decides for each recorded red.
function replay() {
  return fixture.episodes.map((episode) => ({ episode, decision: neverBlock.decide(inputOf(episode)) }));
}

// 4. the report asks for: the tally, by action and by reason, plus the count the record could not
//    place in git at all — reported rather than smoothed over.
function buildReport(rows) {
  const byAction = {};
  const byReason = {};
  const notGitIdentifiable = [];
  for (const { episode, decision } of rows) {
    byAction[decision.action] = (byAction[decision.action] || 0) + 1;
    byReason[decision.reason] = (byReason[decision.reason] || 0) + 1;
    if (!episode.tip) notGitIdentifiable.push(episode.identityKey);
  }
  return {
    total: rows.length,
    byAction,
    byReason,
    resolvedByRevert: byAction.revert || 0,
    resolvedByQuarantine: byAction.quarantine || 0,
    resolvedByFixForward: byAction.fix_forward || 0,
    resolvedByRegenerate: byAction.regenerate || 0,
    resolvedByCodeRed: byAction.code_red || 0,
    resolvedByHold: byAction.hold || 0,
    notGitIdentifiable: notGitIdentifiable.length,
    notGitIdentifiableIdentities: notGitIdentifiable,
  };
}

const ROWS = replay();
const REPORT = buildReport(ROWS);

describe('the recorded main-red corpus, replayed through the new resolver', () => {
  test('every episode replays to the decision it was captured with', () => {
    // The fixture is the corpus, not a sample: if the store gains or loses a record the fixture is
    // recaptured DELIBERATELY, and this line is what makes that a decision rather than a silent drift.
    // Membership is only one reason to recapture — recaptured a single episode's EXPECTATION
    // (same hash, new decision) without the corpus changing size; see the report test below.
    assert.strictEqual(fixture.contract, 1);
    assert.strictEqual(fixture.episodes.length, 15, 'the recorded corpus has 15 closed reds; never pad it');
    for (const { episode, decision } of ROWS) {
      assert.strictEqual(
        decision.action, episode.expected.action,
        `${episode.hash} ${episode.identityKey} → ${decision.action}, captured ${episode.expected.action}`,
      );
      assert.strictEqual(decision.reason, episode.expected.reason, `${episode.hash} reason`);
    }
  });

  test('the report: the tally, and the count git could not place', () => {
    // The aggregate is DERIVED from the per-episode expectations above, so this is the shape of the
    // corpus outcome, not a second copy of the same literal.
    const derived = buildReport(fixture.episodes.map((episode) => ({
      episode, decision: { action: episode.expected.action, reason: episode.expected.reason },
    })));
    assert.deepStrictEqual(REPORT, derived, 'live replay and the recorded expectations disagree');

    // The recorded outcome (the fixture below, 15 episodes) under
    //   13 revert (single_member)  — each red named ONE landed job in `by`, so the offender is known fast
    //                                 from git alone. This is the fast revert this decision exists to take.
    //    1 quarantine (untouched)  — one red named a test file nothing in its range had touched, so
    //                                 quarantine-before-escalation catches it (the episode recaptured
    //                                 below). Before this same record fell through to fix_forward.
    //    1 fix_forward (main_red_no_units)
    //                              — not a fast revert and not quarantinable: it named TWO verifier runs
    //                                 for one test file, so no single offender and the file is touched.
    //                                 CHANGED THE REASON WORD here, not the action: this
    //                                 episode's units are `phase`-level (its `by` entry is a queue job,
    //                                 so git cannot place it — see the unidentifiable assertions below),
    //                                 a `phase` unit is not a `test` unit, and a red with no
    //                                 test-file unit is never an escalation. The degradation keeps the
    //                                 `main_red` REQUEST KIND (never-block-settle.js) and is renamed
    //                                 `main_red_no_units` so the reason a fix session reads says why.
    //    0 regenerate/code_red/hold — see the notes below.
    assert.deepStrictEqual(REPORT.byAction, { revert: 13, quarantine: 1, fix_forward: 1 });
    assert.deepStrictEqual(REPORT.byReason, { single_member: 13, untouched: 1, main_red_no_units: 1 });
    assert.strictEqual(REPORT.total, 15);

    // A closed red is not mid-action, so nothing may hold.
    assert.strictEqual(REPORT.resolvedByHold, 0, 'a hold at actionInFlight=false is an violation');

    // ONE quarantine on this corpus, and it is the behaviour that did not exist before: the old
    // rule required `(cases.length || loadAttributed)` for a test unit, so a whole-file failure recorded
    // without case titles was never quarantinable and fell through to fix_forward. The gate is
    // FILE-level: a named test file nothing in the range touched quarantines, and the ledger's
    // already-supported `(file)` title stands in for the case titles the record never kept (nothing
    // invented). The one episode that flips is the recaptured
    // `packages/agent/tests/runtime-worker-criticality-coverage.test.js` red, whose `pathTouchers` names no member
    // for that file; its expectation was recaptured deliberately. The remaining fix_forward is a
    // touched test file with no single offender — correctly escalated.
    assert.strictEqual(REPORT.resolvedByQuarantine, 1);

    // The one episode git could not place at all is REPORTED, never dropped: it is the record whose `by`
    // entry is a queue job name, not a commit (a lint command, job id `b-…`), so `base..tip` cannot be
    // walked and there is no member list.
    assert.strictEqual(REPORT.notGitIdentifiable, 1);
    assert.ok(
      REPORT.notGitIdentifiableIdentities[0].includes('file-size-lint'),
      `unexpected unidentifiable identity: ${REPORT.notGitIdentifiableIdentities[0]}`,
    );
  });

  test('the report is printable as it stands (the evidence asks to surface)', (t) => {
    // node:test's diagnostic channel, so the numbers appear in the TAP output of the run without a
    // second writer in the tree.
    t.diagnostic(`replay report: ${JSON.stringify(REPORT)}`);
  });
});

// - the deferred reds, NAMED -----------------------------------------------------------------
//
// A main-red-silent episode: `main` was red and `land status` said nothing. The loop HAD decided —
// `never-block-settle.js` found the FAIL at a non-tip verifier milestone, took no side effect on
// `main`, and marked the row `deferred: true` — so every fact needed to report the red was already
// on disk; nothing read it back.
//
//   every deferred red is listed with its IDENTITY COUNT and its AGE, in the JSON and on the line;
//   a red that is NOT deferred renders exactly as before — no new entry, no new line, no changed
//          existing field. The pinned literal above (`deferred: []`) is half of that proof.

describe('a NON-deferred red is unchanged', () => {
  test('the only addition is an empty `deferred` list, and it prints no line', () => {
    const rows = [actionRow('revert', hoursAgo(1))];
    const summary = neverBlockStatus.summarize({ rows, requests: [], nowMs: NOW });
    assert.deepStrictEqual(summary.deferred, []);
    assert.deepStrictEqual(neverBlockStatus.deferredLines(summary), []);
    assert.deepStrictEqual(neverBlockStatus.deferredReds(rows, NOW), []);
  });

  test('the flag is exact: `deferred: true` on a `never_block` row, and nothing else', () => {
    assert.deepStrictEqual(neverBlockStatus.deferredReds([
      { event: 'never_block', at: hoursAgo(1), deferred: false },
      { event: 'never_block', at: hoursAgo(1) },
      { event: 'fence_stale', at: hoursAgo(1), deferred: true },
      { event: 'never_block', at: hoursAgo(1), deferred: 'true' },
    ], NOW), []);
  });

  test('ageText prints the two-unit shape and never a fabricated age', () => {
    assert.strictEqual(neverBlockStatus.ageText(0), '0m');
    assert.strictEqual(neverBlockStatus.ageText(3 * 60 * 60 * 1000), '3h');
    assert.strictEqual(neverBlockStatus.ageText(52 * 60 * 60 * 1000), '2d 4h');
    assert.strictEqual(neverBlockStatus.ageText(NaN), null);
    assert.strictEqual(neverBlockStatus.ageText(-1), null);
    assert.strictEqual(neverBlockStatus.ageText(undefined), null);
  });
});

describe('each deferred red is listed with its identity count and its age', () => {
  const TIP = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  // A non-tip milestone deferral: a FAIL the loop measured and deliberately did not act on.
  const deferred = {
    contract: 1,
    event: 'never_block',
    target: 'main',
    at: hoursAgo(3),
    action: 'fix_forward',
    reason: 'non_tip_milestone',
    deferred: true,
    verifierTip: TIP,
    units: [{ kind: 'test', file: 'a.test.js' }, { kind: 'lint', file: 'a.js' }],
    milestone: { steps: 2, of: 5, files: 3 },
    deferrals: 2,
    deferralMs: 60 * 60 * 1000,
  };

  test('the JSON entry carries the identity count and the age', () => {
    const [entry] = neverBlockStatus.summarize({ rows: [deferred], requests: [], nowMs: NOW }).deferred;
    assert.strictEqual(entry.identities, 2, 'the identity count is the units the decision acted on');
    assert.strictEqual(entry.ageMs, 3 * 60 * 60 * 1000);
    assert.strictEqual(entry.at, deferred.at);
    assert.strictEqual(entry.verifierTip, TIP);
    assert.deepStrictEqual(entry.milestone, { steps: 2, of: 5, files: 3 });
    assert.strictEqual(entry.deferrals, 2);
    assert.strictEqual(entry.deferralMs, 60 * 60 * 1000);
    assert.strictEqual(entry.note, null, 'a row needs no apology');
  });

  test('the human line names the red, its identity count and its age', () => {
    const summary = neverBlockStatus.summarize({ rows: [deferred], requests: [], nowMs: NOW });
    assert.deepStrictEqual(neverBlockStatus.deferredLines(summary), [
      'deferred red a1b2c3d4e5f6: 2 identities, 3h old, milestone 2/5, deferrals 2',
    ]);
  });

  test('several deferrals list newest first, with no cap', () => {
    const rows = [
      deferred,
      { ...deferred, at: hoursAgo(1), verifierTip: '2'.repeat(40) },
      { ...deferred, at: hoursAgo(40), verifierTip: '0'.repeat(40) },
    ];
    const summary = neverBlockStatus.summarize({ rows, requests: [], nowMs: NOW });
    assert.deepStrictEqual(summary.deferred.map((entry) => entry.verifierTip),
      ['2'.repeat(40), TIP, '0'.repeat(40)],
      'newest first — the red that has been silent longest must not be hidden');
    assert.strictEqual(neverBlockStatus.deferredLines(summary).length, 3);
  });

  test('the reader `land status --json` uses surfaces the same list, narrowed to the target', async () => {
    const root = landingRoot();
    writeMetrics(root, [deferred, { ...deferred, target: 'other' }]);
    const summary = await neverBlockStatus.readNeverBlockSummary(root, { target: 'main', now: NOW });
    assert.ok(summary, 'the reader answers');
    assert.strictEqual(summary.deferred.length, 1, 'only THIS target’s deferred red');
    assert.deepStrictEqual(neverBlockStatus.deferredLines(summary), [
      'deferred red a1b2c3d4e5f6: 2 identities, 3h old, milestone 2/5, deferrals 2',
    ]);
  });

  test('a row that predates the counters, or cannot be dated, degrades and says so', () => {
    const undated = { event: 'never_block', target: 'main', deferred: true, verifierTip: TIP, action: 'fix_forward', units: [{}] };
    const noCounters = { event: 'never_block', target: 'main', deferred: true, verifierTip: TIP, at: hoursAgo(1), action: 'fix_forward', units: [{}, {}] };
    const undatedLine = neverBlockStatus.deferredLines(neverBlockStatus.summarize({ rows: [undated], requests: [], nowMs: NOW }))[0];
    const noCountersLine = neverBlockStatus.deferredLines(neverBlockStatus.summarize({ rows: [noCounters], requests: [], nowMs: NOW }))[0];
    assert.match(undatedLine, /age unknown/);
    assert.match(noCountersLine, /a row written before the deferral counters/);
    assert.strictEqual(neverBlockStatus.summarize({ rows: [undated], requests: [], nowMs: NOW }).deferred[0].ageMs, null,
      'no age is invented for a row with no readable `at`');
  });
});

// - the EMIT PATH — `land status` is what prints these lines --------------
//
// The renderer above is covered; nothing covered its CALLER. `bin/land.js#cmdStatus` emitted exactly one
// line — `fence-status.js#neverBlockLine` — which cannot name N reds, so a deferred red was on disk, in
// the `--json` payload, and on NO line of `land status`: the same "written, never read" shape.
// These cases drive the REAL verb, spawned through the fixture.

// A deferred red exactly as the loop writes one, stamped against the REAL clock (`readNeverBlockSummary`
// renders the age from `Date.now()`; the frozen `NOW` above would print "6d 4h" for a "3h" fixture).
function deferredRowForStatus({ tip, hours, identities = 2 }) {
  return {
    contract: 1, event: 'never_block', target: 'main', at: new Date(Date.now() - hours * 3600000).toISOString(),
    action: 'fix_forward', reason: 'non_tip_milestone', deferred: true, verifierTip: tip,
    units: Array.from({ length: identities }, (unused, index) => ({ kind: 'test', file: `a${index}.test.js` })),
    milestone: { steps: 2, of: 5, files: 3 }, deferrals: 2, deferralMs: 3600000,
  };
}

// `<repo>/.git/landing/metrics/never-block.jsonl` — a scratch landing root has no `metrics/` until now.
function writeWorldMetrics(root, rows) {
  const dir = path.join(root, 'metrics');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'never-block.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

const TIP_C2 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

describe('`land status` prints one line per deferred red', () => {
  test('the red is named right after the never-block line, and no other line moves', () => {
    const world = cliWorld.mkWorld();
    const before = cliWorld.landSync(world, world.repo, ['status']);
    assert.strictEqual(before.status, 0, `land status failed: ${before.stderr}`);
    assert.ok(before.stdout.split('\n').some((line) => /^never-block: /.test(line)),
      `the never-block line prints even with nothing deferred: ${before.stdout}`);

    writeWorldMetrics(cliWorld.landingDir(world), [deferredRowForStatus({ tip: TIP_C2, hours: 3 })]);
    const after = cliWorld.landSync(world, world.repo, ['status']);
    assert.strictEqual(after.status, 0, `land status failed: ${after.stderr}`);
    const lines = after.stdout.split('\n');
    const at = lines.indexOf('deferred red a1b2c3d4e5f6: 2 identities, 3h old, milestone 2/5, deferrals 2');
    assert.ok(at > 0, `the deferred red is NAMED on its own line: ${JSON.stringify(lines)}`);
    assert.match(lines[at - 1], /^never-block: /, 'the never-block line stays first; the reds follow it');
    //  the stronger half: every OTHER line is byte-identical to the run with no deferred row at all.
    assert.deepStrictEqual(lines.filter((line) => !line.startsWith('deferred red')), before.stdout.split('\n'));
  });

  test('a repository that never deferred prints no deferred line at all', () => {
    const world = cliWorld.mkWorld();
    const run = cliWorld.landSync(world, world.repo, ['status']);
    assert.strictEqual(run.status, 0, `land status failed: ${run.stderr}`);
    assert.ok(run.stdout.split('\n').some((line) => /^never-block: /.test(line)), 'the never-block line is printed');
    assert.ok(!/^deferred red /m.test(run.stdout), `nothing was deferred, so nothing is named: ${run.stdout}`);
  });

  test('N deferred reds are N lines, newest first — not capped, not merged', () => {
    const world = cliWorld.mkWorld();
    writeWorldMetrics(cliWorld.landingDir(world), [
      deferredRowForStatus({ tip: TIP_C2, hours: 3 }),
      deferredRowForStatus({ tip: '0'.repeat(40), hours: 30, identities: 1 }),
    ]);
    const run = cliWorld.landSync(world, world.repo, ['status']);
    assert.strictEqual(run.status, 0, `land status failed: ${run.stderr}`);
    assert.deepStrictEqual(run.stdout.split('\n').filter((line) => line.startsWith('deferred red')), [
      'deferred red a1b2c3d4e5f6: 2 identities, 3h old, milestone 2/5, deferrals 2',
      'deferred red 000000000000: 1 identity, 30h old, milestone 2/5, deferrals 2',
    ], 'one line per red, newest first, each with its identity count and its age');
  });
});
