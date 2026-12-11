'use strict';

// Restart ledger: which sessions a restart revived, and whether its carried turns survived.
//
// A preflight prediction can fail: a session listed under `willAdopt` may instead be revived, and the
// boot-reconcile line names only the HOST while the `restore_complete` row prints only totals — so
// nobody can tell WHICH sessions were revived, from which host, or that the prediction had failed.
// These tests pin the three pieces of the instrumentation:
//   - the boot-reconcile line carries the removed host's session ids (8-char prefixes);
//   - the rollup carries `revivedSessions[{id,reason}]` and the ledger's restore_complete
//     surface carries `predictedAdoptButRevived` = preflight.willAdopt ∩ revived ids;
//   - nothing here changes an adopt/revive/kill decision -- see the existing restore,
//     boot-reconcile and host-adoption suites, which pass unchanged.
//
// Ids are invented; no test reads or writes the machine's real ledger.
//
// The external-SIGKILL labelling and the once-per-window respawn-loop notice are folded in from
// the former restart-external-kill.test.js at the bottom of this file.

const { describe, it, test } = require('node:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');

const { createHostAdoptionRollup, recordRestoreRevive } = require('../lib/host-adoption-metrics');
const ledger = require('../lib/restart-ledger');
const health = require('../lib/restart-health-window');
const outcomeTruth = require('../lib/restart-outcome-truth');
const pidCommand = require('../server/parts/57-pid-command');
const { readLogicalSource } = require('./helpers/source-slice');
const { waitFor } = require('../../../tools/wait-for');

const quiet = { logger: { log() {} } };
// The composed server source, named by the tree's own layout (never a literal directory name).
const SERVER_JS_PATH = path.join(__dirname, '..', 'server.js');
const serverSource = readLogicalSource(path.relative(path.resolve(__dirname, '..', '..', '..'), SERVER_JS_PATH).split(path.sep).join('/'));
const ID_A = 'aaaa1111-2222-3333-4444-555566667777';
const ID_B = 'bbbb8888-9999-0000-1111-222233334444';
const ID_C = 'cccc5555-6666-7777-8888-999900001111';

function tempLedgerFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-revived-'));
  return { filePath: path.join(dir, `${name}.jsonl`), dir };
}

function summaryWithRevivals(rollup) {
  // What lib/restart-outcome-truth.js:appendRestoreCompleteLedger composes: `proxy` first, then
  // the rollup summary -- and what lib/restart-ledger.js's 10-key bound then truncates.
  return { proxy: { action: 'none', pid: null, openStreams: null, closureDiffers: null }, ...rollup.summary() };
}

describe('the boot-reconcile line names the sessions a removed host carried', () => {
  it('formats the carried ids as 8-char prefixes, joined, and tolerates an empty list', () => {
    assert.strictEqual(pidCommand._formatCarriedSessionIds([ID_A, ID_B]), 'aaaa1111,bbbb8888');
    assert.strictEqual(pidCommand._formatCarriedSessionIds([ID_A]), 'aaaa1111');
    assert.strictEqual(pidCommand._formatCarriedSessionIds([]), '');
    assert.strictEqual(pidCommand._formatCarriedSessionIds(undefined), '');
    assert.strictEqual(pidCommand._formatCarriedSessionIds('not-an-array'), '');
    // A non-string id is still named (host state comes from the wire).
    assert.strictEqual(pidCommand._formatCarriedSessionIds([123456789]), '12345678');
    // A short id is not padded into something longer than it is.
    assert.strictEqual(pidCommand._formatCarriedSessionIds(['abc', ID_A]), 'abc,aaaa1111');
  });

  it('every stale / unprobeable / orphan boot-reconcile line carries the field', () => {
    const source = serverSource;
    const lines = source.split('\n').filter((line) => /\[boot-reconcile\]/.test(line) && /carried sessions=/.test(line));
    assert.ok(
      lines.some((line) => /stale host \$\{record\.hostId\} \(pid=\$\{record\.pid\}\) reason=\$\{killReason\} carried sessions=\$\{/.test(line)),
      'the stale-record line names the probe-confirmed sessions it carried',
    );
    assert.ok(
      lines.some((line) => /failed to probe alive reason=\$\{killReason\} carried sessions=\$\{/.test(line)),
      'the alive-but-unprobeable line names the sessions it carried',
    );
    assert.ok(
      lines.some((line) => /orphan host \$\{record\.hostId\} \(pid=\$\{record\.pid\}\) reason=orphan-host carried sessions=\$\{/.test(line)),
      'the orphan-host line names the record\'s own session list',
    );
    assert.ok(
      source.includes("const carriedIds = _formatCarriedSessionIds(matching) || 'none';"),
      'the two probe branches format the probe-derived `matching` list once, as `carriedIds`',
    );
    assert.strictEqual(
      source.split('\n').filter((line) => /\[boot-reconcile\]/.test(line) && /carried sessions=\$\{carriedIds\}/.test(line)).length, 3,
      'all three probe-branch lines (stale, refused-pid, alive-but-unprobeable) interpolate that list',
    );
  });
});

describe('the rollup names who was revived and why', () => {
  it('recordRevived stores {id, reason} and never touches the counters', () => {
    const rollup = createHostAdoptionRollup();
    rollup.recordOutcome('revived');
    rollup.recordRevived(ID_A, 'stale-record');
    rollup.recordRevived(ID_B, 'no-host');
    const summary = rollup.summary();
    assert.deepStrictEqual(summary.revivedSessions, [
      { id: ID_A, reason: 'stale-record' },
      { id: ID_B, reason: 'no-host' },
    ]);
    assert.strictEqual(summary.revived, 1, 'counting stays with recordOutcome (recordEagerRevive)');
    assert.strictEqual(summary.attempted, 1);
  });

  it('bounds the reason and defaults a missing sessionId/reason without throwing', () => {
    const rollup = createHostAdoptionRollup();
    rollup.recordRevived(ID_A, 'x'.repeat(200));
    rollup.recordRevived(undefined, undefined);
    const [first, second] = rollup.summary().revivedSessions;
    assert.strictEqual(first.reason.length, 80);
    assert.deepStrictEqual(second, { id: '', reason: '' });
  });

  it('recordRestoreRevive resolves the reason vocabulary (host-kill > task reason > no-host)', () => {
    const rollup = createHostAdoptionRollup();
    // The host-kill reason wins: the reconcile removed this session's host (stale/orphan/crash-cap).
    assert.strictEqual(
      recordRestoreRevive(rollup, ID_A, { killedReason: 'probe:floor-version-mismatch', reviveReason: 'adopt-failed', hadSurvivingHost: true }),
      'probe:floor-version-mismatch',
    );
    // A live host was found and the reattach failed -> the task's own reason.
    assert.strictEqual(recordRestoreRevive(rollup, ID_B, { reviveReason: 'adopt-failed', hadSurvivingHost: true }), 'adopt-failed');
    // No surviving host at all.
    assert.strictEqual(recordRestoreRevive(rollup, ID_C, { hadSurvivingHost: false }), 'no-host');
    assert.deepStrictEqual(rollup.summary().revivedSessions.map((r) => r.reason), ['probe:floor-version-mismatch', 'adopt-failed', 'no-host']);
    // A rollup that cannot record (older instance, partial stub) is a no-op, never a throw.
    assert.strictEqual(recordRestoreRevive(null, ID_A, { killedReason: 'orphan-host' }), '');
    assert.strictEqual(recordRestoreRevive({}, ID_A, { killedReason: 'orphan-host' }), '');
    // No detail (or an explicit null) is still safe: nothing known about the host reads as 'no-host'.
    assert.strictEqual(recordRestoreRevive(rollup, ID_A), 'no-host');
    assert.strictEqual(recordRestoreRevive(rollup, ID_A, null), 'no-host');
  });

  it('caps revivedSessions at 50 entries, newest kept (FIFO)', () => {
    const rollup = createHostAdoptionRollup();
    for (let i = 0; i < 60; i++) rollup.recordRevived(`id-${i}`, 'probe:pid-dead');
    const list = rollup.summary().revivedSessions;
    assert.strictEqual(list.length, 50);
    assert.strictEqual(list[0].id, 'id-10');
    assert.strictEqual(list[49].id, 'id-59');
  });
});

describe('restore_complete carries the revival, and the reader joins the prediction', () => {
  it('the id+reason reaches the row through the real writer\'s 10-key bound', () => {
    const { filePath } = tempLedgerFile('row');
    const opts = { filePath, ...quiet };
    const rollup = createHostAdoptionRollup({ now: () => 1000 });
    rollup.markRestoreStarted();
    rollup.recordOutcome('adopted', 12);
    rollup.recordOutcome('revived');
    rollup.recordRevived(ID_A, 'stale-record');
    const receipt = ledger.beginRestartReceipt({
      method: 'api', requester: { source: 'test' }, reason: 'revived', build: 'b1',
      guardVerdict: { blocked: false, blockers: [], preflight: { willAdopt: [ID_B, ID_A], willHandoff: [], willRevive: [] } },
    }, opts);
    ledger.appendRestartReceiptStage(receipt.restartId, 'restore_complete', {
      newPid: 4242, build: 'b2', adoption: summaryWithRevivals(rollup),
    }, opts);

    const row = ledger.readRestartLedgerEntries({ filePath }).find((r) => r.stage === 'restore_complete');
    assert.deepStrictEqual(row.adoption.revivedSessions, [{ id: ID_A, reason: 'stale-record' }]);
    assert.strictEqual(row.adoption.revived, 1);
    assert.strictEqual(row.adoption.attempted, 2);

    const built = ledger.buildRestartReceipts(ledger.readRestartLedgerEntries({ filePath }))
      .find((r) => r.restartId === receipt.restartId);
    assert.deepStrictEqual(built.adoption.predictedAdoptButRevived, [ID_A], 'preflight.willAdopt ∩ revived ids');
    assert.deepStrictEqual(built.adoption.revivedSessions, [{ id: ID_A, reason: 'stale-record' }]);
  });

  it('a revival the preflight did NOT predict is absent from the join, and one it did predict is present', () => {
    const { filePath } = tempLedgerFile('join');
    const opts = { filePath, ...quiet };
    const rollup = createHostAdoptionRollup();
    rollup.recordRevived(ID_A, 'orphan-host'); // predicted for adoption
    rollup.recordRevived(ID_C, 'no-host'); // never in the preflight at all
    const receipt = ledger.beginRestartReceipt({
      method: 'api', requester: { source: 'test' }, reason: 'revived', build: 'b1',
      guardVerdict: { blocked: false, blockers: [], preflight: { willAdopt: [ID_B, ID_A], willHandoff: [ID_C], willRevive: [] } },
    }, opts);
    ledger.appendRestartReceiptStage(receipt.restartId, 'restore_complete', { newPid: 1, build: 'b2', adoption: summaryWithRevivals(rollup) }, opts);

    const built = ledger.buildRestartReceipts(ledger.readRestartLedgerEntries({ filePath }))
      .find((r) => r.restartId === receipt.restartId);
    assert.deepStrictEqual(built.adoption.predictedAdoptButRevived, [ID_A]);
  });

  it('omits the field entirely when the restart carries no preflight (an unknown prediction is not "none")', () => {
    const { filePath } = tempLedgerFile('nopreflight');
    const opts = { filePath, ...quiet };
    const rollup = createHostAdoptionRollup();
    rollup.recordRevived(ID_A, 'stale-record');
    const receipt = ledger.beginRestartReceipt({ method: 'launchd-respawn', requester: { source: 'launchd' }, reason: 'respawn', build: 'b1' }, opts);
    ledger.appendRestartReceiptStage(receipt.restartId, 'restore_complete', { newPid: 2, build: 'b2', adoption: summaryWithRevivals(rollup) }, opts);

    const built = ledger.buildRestartReceipts(ledger.readRestartLedgerEntries({ filePath }))
      .find((r) => r.restartId === receipt.restartId);
    assert.strictEqual(Object.hasOwn(built.adoption, 'predictedAdoptButRevived'), false);
    assert.deepStrictEqual(built.adoption.revivedSessions, [{ id: ID_A, reason: 'stale-record' }]);
  });

  it('the served restore-outcome rows carry the same join, and stay accurate across two restarts', async () => {
    const { filePath } = tempLedgerFile('outcomes');
    const opts = { filePath, ...quiet };
    const first = ledger.beginRestartReceipt({
      method: 'api', requester: { source: 'test' }, reason: 'revived-1', build: 'b1',
      guardVerdict: { blocked: false, blockers: [], preflight: { willAdopt: [ID_A], willHandoff: [], willRevive: [] } },
    }, opts);
    const r1 = createHostAdoptionRollup();
    r1.recordRevived(ID_A, 'stale-record');
    ledger.appendRestartReceiptStage(first.restartId, 'restore_complete', { newPid: 11, build: 'b1', adoption: summaryWithRevivals(r1) }, opts);

    const second = ledger.beginRestartReceipt({
      method: 'api', requester: { source: 'test' }, reason: 'revived-2', build: 'b1',
      guardVerdict: { blocked: false, blockers: [], preflight: { willAdopt: [ID_B], willHandoff: [], willRevive: [] } },
    }, opts);
    const r2 = createHostAdoptionRollup();
    r2.recordRevived(ID_C, 'no-host');
    ledger.appendRestartReceiptStage(second.restartId, 'restore_complete', { newPid: 12, build: 'b1', adoption: summaryWithRevivals(r2) }, opts);

    const outcomes = await ledger.readRecentRestoreOutcomes({ filePath });
    assert.deepStrictEqual(outcomes.map((row) => row.restartId), [second.restartId, first.restartId]);
    assert.deepStrictEqual(outcomes[0].adoption.predictedAdoptButRevived, [], 'nothing the preflight predicted was revived');
    assert.deepStrictEqual(outcomes[1].adoption.predictedAdoptButRevived, [ID_A]);
    assert.deepStrictEqual(outcomes[1].adoption.revivedSessions, [{ id: ID_A, reason: 'stale-record' }]);
  });
});

describe('the requested row records the open turns a restart cuts', () => {
  it('carries openTurnsCut when the guard lists one, and keeps the old row shape when it lists none', () => {
    const { filePath, dir } = tempLedgerFile('open-turns');
    const prior = process.env.CTM_RESTART_LEDGER_PATH;
    process.env.CTM_RESTART_LEDGER_PATH = filePath;
    try {
      const req = { headers: { 'x-ctm-restart-requester': 'test-requester pid=1 tty=none' }, socket: {} };
      const cut = [{ sessionId: ID_A, openTurnAgeMs: 11 * 60_000, hosted: true }];
      ledger.ledgerRestartAttempt({
        req, reqUrl: new URL('http://localhost/api/restart/ctm?force=true'),
        guard: { blockingCount: 0, blockers: [], openTurnsCut: cut }, force: true, build: 'test-build',
      });
      ledger.ledgerRestartAttempt({
        req, reqUrl: new URL('http://localhost/api/restart/ctm'),
        guard: { blockingCount: 0, blockers: [], openTurnsCut: [] }, force: false, build: 'test-build',
      });
      const rows = ledger.readRestartLedgerEntries({ filePath }).filter((row) => row.stage === 'requested');
      assert.equal(rows.length, 2);
      assert.equal(rows[0].force, true, 'the row names the restart reason: forced');
      assert.deepEqual(rows[0].guardVerdict.openTurnsCut, cut, 'session id, turn age and hosted travel into the row');
      assert.equal('openTurnsCut' in rows[1].guardVerdict, false, 'a restart that cuts nothing keeps the old row shape');
    } finally {
      if (prior === undefined) delete process.env.CTM_RESTART_LEDGER_PATH; else process.env.CTM_RESTART_LEDGER_PATH = prior;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('every restart records whether the turns it carried survived', () => {
  const ID_P1 = '11111111-2222-4333-8444-555555555555';
  const ID_P2 = '99999999-8888-4777-8666-555555555555';
  const ID_N = '22222222-3333-4444-8555-666666666666';
  // The `requested` row's evidence, as the restart guard writes it: 3 open turns, 2 proven (carried by the proof),
  // 1 not hosted (always cut). The ids are invented.
  const CUT = [
    { sessionId: ID_P1, openTurnAgeMs: 2_000, hosted: true, proven: true, why: 'own_scope' },
    { sessionId: ID_P2, openTurnAgeMs: 3_000, hosted: true, proven: true, why: 'own_scope' },
    { sessionId: ID_N, openTurnAgeMs: 4_000, hosted: false, proven: false, why: 'not_hosted' },
  ];
  // The exact 10 keys boundedRecordDetail keeps for `adoption` (lib/restart-ledger.js:57-68) -- pinned so
  // the survival record cannot smuggle a key in there.
  const ADOPTION_KEYS = ['proxy', 'attempted', 'adopted', 'revived', 'deferred', 'handedOff', 'handoffs', 'killed', 'revivedSessions', 'firstAdoptedMs'];

  // Runs `fn` with the ledger pinned to `filePath` AND the module's boot restartId restored after, so the
  // shared module state (getBootRestartId/setBootRestartId) cannot leak into a sibling test.
  function withLedgerEnv(filePath, fn) {
    const prior = process.env.CTM_RESTART_LEDGER_PATH;
    const priorBoot = ledger.getBootRestartId();
    process.env.CTM_RESTART_LEDGER_PATH = filePath;
    try { return fn(); } finally {
      if (prior === undefined) delete process.env.CTM_RESTART_LEDGER_PATH; else process.env.CTM_RESTART_LEDGER_PATH = prior;
      ledger.setBootRestartId(priorBoot);
    }
  }

  function writeRequestedAndRestore(filePath, restartId, rollup, warns) {
    const receipt = ledger.beginRestartReceipt({
      restartId, method: 'api', requester: { source: 'test' }, reason: 'survival', build: 'b1',
      guardVerdict: { blocked: false, blockers: [], openTurnsCut: CUT },
    });
    ledger.setBootRestartId(receipt.restartId);
    outcomeTruth.appendRestoreCompleteLedger({
      build: 'b2',
      summary: () => summaryWithRevivals(rollup),
      errorSink: { report() {} },
      proxyOutcome: () => ({ action: 'none', pid: null, openStreams: null, closureDiffers: null }),
      logger: { warn: (msg) => warns.push(msg) },
    });
    return receipt;
  }

  it('a proven turn the restart revived is the mismatch, and one warn line names it', () => {
    const { filePath, dir } = tempLedgerFile('survival-mismatch');
    const warns = [];
    try {
      withLedgerEnv(filePath, () => {
        const rollup = createHostAdoptionRollup();
        rollup.recordRevived(ID_P1, 'stale-record'); // the proof said ID_P1's host survives; it did not
        const receipt = writeRequestedAndRestore(filePath, 'survival-mismatch-1', rollup, warns);
        const row = ledger.readRestartLedgerEntries({ filePath }).find((r) => r.stage === 'restore_complete');
        assert.deepStrictEqual(row.survival, {
          openTurns: 3,
          proven: 2,
          lost: [{ sessionId: ID_P1, proven: true, why: 'own_scope' }],
          mismatch: 1,
        });
        assert.strictEqual(Object.hasOwn(row, 'survival'), true, 'survival is a TOP-LEVEL key, past the 10-key adoption window');
        // `adoption` is untouched -- still exactly 10 keys, the same set as before the survival record.
        assert.deepStrictEqual(Object.keys(row.adoption), ADOPTION_KEYS);
        assert.ok(Object.keys(row.adoption).length <= 10);
        // The receipts reader surfaces it for this restart.
        const built = ledger.buildRestartReceipts(ledger.readRestartLedgerEntries({ filePath }))
          .find((r) => r.restartId === receipt.restartId);
        assert.deepStrictEqual(built.survival, row.survival);
      });
      assert.strictEqual(warns.length, 1, 'exactly one mismatch line');
      assert.strictEqual(warns[0], `[restart] survival mismatch restartId=survival-mismatch-1 sessions=${ID_P1}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('every carried turn adopted (nothing revived or missing) is lost:[], mismatch:0, no warn', () => {
    const { filePath, dir } = tempLedgerFile('survival-clean');
    const warns = [];
    try {
      withLedgerEnv(filePath, () => {
        writeRequestedAndRestore(filePath, 'survival-clean-1', createHostAdoptionRollup(), warns);
        const row = ledger.readRestartLedgerEntries({ filePath }).find((r) => r.stage === 'restore_complete');
        assert.deepStrictEqual(row.survival, { openTurns: 3, proven: 2, lost: [], mismatch: 0 });
      });
      assert.strictEqual(warns.length, 0, 'a clean restart logs nothing');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adopted set: a proven turn ABSENT from the adopted set is lost; an absent set is "unknown"', () => {
    const requestedRow = { guardVerdict: { openTurnsCut: CUT } };
    const restoreRow = { adoption: { revivedSessions: [] } };
    // Every recorded turn was adopted -> nothing lost.
    assert.deepStrictEqual(
      ledger.survivalOutcome(requestedRow, restoreRow, { adoptedSessionIds: [ID_P1, ID_P2, ID_N] }),
      { openTurns: 3, proven: 2, lost: [], mismatch: 0 },
    );
    // ID_P2 was carried by the proof but never adopted -> the silent lost turn the survival record exists to catch.
    assert.deepStrictEqual(
      ledger.survivalOutcome(requestedRow, restoreRow, { adoptedSessionIds: new Set([ID_P1, ID_N]) }),
      { openTurns: 3, proven: 2, lost: [{ sessionId: ID_P2, proven: true, why: 'own_scope' }], mismatch: 1 },
    );
    // No adopted set supplied -> only a revive is evidence of a cut (an unknown set never reads as "none").
    assert.deepStrictEqual(
      ledger.survivalOutcome(requestedRow, restoreRow),
      { openTurns: 3, proven: 2, lost: [], mismatch: 0 },
    );
    // A row with no evidence at all is all-zeroes, never a throw.
    assert.deepStrictEqual(
      ledger.survivalOutcome(null, null),
      { openTurns: 0, proven: 0, lost: [], mismatch: 0 },
    );
  });

  it('a restore row with no matching requested row carries no survival key', () => {
    const { filePath, dir } = tempLedgerFile('survival-norequest');
    try {
      withLedgerEnv(filePath, () => {
        const writeRestore = () => outcomeTruth.appendRestoreCompleteLedger({
          build: 'b2',
          summary: () => summaryWithRevivals(createHostAdoptionRollup()),
          errorSink: { report() {} },
          proxyOutcome: () => ({ action: 'none' }),
        });
        ledger.setBootRestartId(''); // (a) a launchd respawn: no restartId at all
        writeRestore();
        ledger.setBootRestartId('survival-ghost-1'); // (b) a restartId nobody wrote a `requested` row for
        writeRestore();
        const rows = ledger.readRestartLedgerEntries({ filePath }).filter((r) => r.stage === 'restore_complete');
        assert.strictEqual(rows.length, 2);
        for (const row of rows) {
          assert.strictEqual(Object.hasOwn(row, 'survival'), false, `${row.restartId || '(no restartId)'} carries no survival`);
        }
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bounds lost[] at 50 (first-seen order) and counts mismatch over the kept window', () => {
    const cut = Array.from({ length: 60 }, (_, i) => ({ sessionId: `s-${i}`, proven: true, why: 'own_scope' }));
    const out = ledger.survivalOutcome(
      { guardVerdict: { openTurnsCut: cut } },
      { adoption: { revivedSessions: [] } },
      { adoptedSessionIds: [] },
    );
    assert.strictEqual(out.openTurns, 60);
    assert.strictEqual(out.proven, 60);
    assert.strictEqual(out.lost.length, 50);
    assert.strictEqual(out.lost[0].sessionId, 's-0');
    assert.strictEqual(out.lost[49].sessionId, 's-49');
    assert.strictEqual(out.mismatch, 50);
  });
});

// ── Validated boot ─────────────────────────────────────────────────────────────────────────────────
// A restart's LATER stage rows can read `requester: {"source":"unknown"}`: the stage rows never carried
// the requester their `requested` row named, so a restart that booted unvalidated code was
// unattributable from its own rows. These pin the fix (stage rows inherit the requester) and the new
// requested-row fields (headSha + validatedBoot).
describe('validated boot: stage rows inherit the requester; the requested row records headSha + validatedBoot', () => {
  it('a stage row carries the requested row\'s requester, never {"source":"unknown"}', () => {
    const { filePath, dir } = tempLedgerFile('validated-boot-requester');
    const opts = { filePath, ...quiet };
    try {
      const requester = {
        source: 'script', raw: 'fleet-apply pid=424242 tty=no-tty to=feedface0000',
        user: 'fleet-apply', pid: 424242, tty: 'no-tty',
      };
      const validatedBoot = { verdict: 'main_ahead_of_validated', validated: 'deadbeef0000' };
      const receipt = ledger.beginRestartReceipt({
        restartId: 'validated-boot-requester-1', method: 'api', requester, reason: 'api-restart', build: 'b1',
        guardVerdict: { blocked: false, blockers: [] },
        headSha: 'feedface0000', validatedBoot,
      }, opts);
      ledger.appendRestartReceiptStage(receipt.restartId, 'new_process_started', { newPid: 7, build: 'b1' }, opts);

      const rows = ledger.readRestartLedgerEntries({ filePath });
      const requested = rows.find((r) => r.stage === 'requested');
      assert.deepStrictEqual(requested.requester, requester);
      assert.strictEqual(requested.headSha, 'feedface0000');
      assert.deepStrictEqual(requested.validatedBoot, validatedBoot);
      assert.deepStrictEqual(requested.request.validatedBoot, validatedBoot, 'the request object carries it too (the marker reads it at boot)');

      const started = rows.find((r) => r.stage === 'new_process_started');
      assert.deepStrictEqual(started.requester, requester, 'the stage row inherits the requested row requester');

      const built = ledger.buildRestartReceipts(rows).find((r) => r.restartId === receipt.restartId);
      assert.strictEqual(built.headSha, 'feedface0000');
      assert.deepStrictEqual(built.validatedBoot, validatedBoot);
      assert.strictEqual(built.newProcess.build, 'b1');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('no requested row keeps the stage caller\'s own requester (or the default)', () => {
    const { filePath, dir } = tempLedgerFile('validated-boot-norequest');
    const opts = { filePath, ...quiet };
    try {
      ledger.appendRestartReceiptStage('validated-boot-ghost-1', 'old_process_force_killed', { oldPid: 5 }, opts);
      ledger.appendRestartReceiptStage('validated-boot-ghost-2', 'failed', { requester: { source: 'explicit' } }, opts);
      const rows = ledger.readRestartLedgerEntries({ filePath });
      assert.deepStrictEqual(rows.find((r) => r.restartId === 'validated-boot-ghost-1').requester, { source: 'unknown' });
      assert.deepStrictEqual(rows.find((r) => r.restartId === 'validated-boot-ghost-2').requester, { source: 'explicit' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('the boot line records the booted sha and the boot verdict on new_process_started/ready', () => {
    const { dir } = tempLedgerFile('validated-boot-line');
    const ledgerPath = path.join(dir, 'ledger.jsonl');
    const markerPath = path.join(dir, 'marker.json');
    const env = { CTM_RESTART_LEDGER_PATH: ledgerPath, CTM_CLEAN_SHUTDOWN_MARKER_PATH: markerPath, HOME: dir };
    const opts = { env, ...quiet };
    const priorBoot = ledger.getBootRestartId();
    const validatedBoot = { verdict: 'validated', validated: 'abc123' };
    try {
      ledger.beginRestartReceipt({
        restartId: 'validated-boot-line-1', method: 'api', requester: { source: 'script', pid: 9 }, reason: 'api-restart', build: 'abc123',
        guardVerdict: { blocked: false, blockers: [] }, headSha: 'abc123', validatedBoot,
      }, opts);
      ledger.writeCleanShutdownMarker(
        { exitCode: 42, reason: 'api-restart', restartId: 'validated-boot-line-1', oldPid: 9, request: { requester: { source: 'script', pid: 9 }, reason: 'api-restart', headSha: 'abc123', validatedBoot }, dbClose: 'clean' },
        { filePath: markerPath },
      );

      const lines = [];
      const orig = console.log;
      console.log = (...args) => lines.push(args.join(' '));
      let record;
      try { record = ledger.logCtmBootLine({ build: 'abc123', nodeVersion: 'v0.0.0', options: opts }); }
      finally { console.log = orig; }
      assert.ok(record && record.restartId === 'validated-boot-line-1');

      const rows = ledger.readRestartLedgerEntries({ filePath: ledgerPath });
      const started = rows.find((r) => r.stage === 'new_process_started');
      assert.strictEqual(started.build, 'abc123');
      assert.deepStrictEqual(started.validatedBoot, validatedBoot);
      assert.deepStrictEqual(started.requester, { source: 'script', pid: 9 }, 'the boot stage row inherits the requested requester');
      assert.deepStrictEqual(rows.find((r) => r.stage === 'ready').validatedBoot, validatedBoot);
      assert.ok(lines.some((l) => l.includes('build=abc123') && l.includes('validated=validated')), 'the boot line names the sha and the verdict');
    } finally {
      ledger.setBootRestartId(priorBoot);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── An ungated boot still records its own verdict ──────────────────────────────────────────────────
// An UNGATED boot -- the self-restart watchdog, a crash respawn, or launchd bringing the box back after
// a kill -- never passed the API door, so its rows carried no verdict. recordBootValidatedCheck is
// called fire-and-forget AFTER the box is listening and appends ONE `boot_validated_check` row when the
// clean-shutdown marker carried no request-time verdict. The git seam is injected here.
describe('an ungated boot records its own validated-boot verdict', () => {
  const V1 = `deadbeef0000${'0'.repeat(28)}`;
  const HEAD1 = `feedface0000${'0'.repeat(28)}`;
  // main is AHEAD of V (merge-base --is-ancestor exits 1) -> the notable verdict.
  const runGitAhead = async (args) => {
    if (args[1] === 'HEAD') return HEAD1;
    if (args.includes('refs/landing/validated/main')) return V1;
    if (args[0] === 'merge-base') throw Object.assign(new Error('not an ancestor'), { code: 1 });
    throw new Error(`unexpected git argv ${JSON.stringify(args)}`);
  };

  it('appends ONE boot_validated_check row and prints the verdict on the [restart-ledger] line', async () => {
    const { filePath, dir } = tempLedgerFile('validated-boot-bootcheck');
    const lines = [];
    try {
      const verdict = await ledger.recordBootValidatedCheck({
        build: 'deadbeef', repoRoot: '/tmp/repo', runGit: runGitAhead, prevMarker: null,
        options: { filePath, logger: { log: (...a) => lines.push(a.join(' ')) } },
      });
      assert.strictEqual(verdict.verdict, 'main_ahead_of_validated');
      const rows = ledger.readRestartLedgerEntries({ filePath });
      assert.strictEqual(rows.length, 1, 'exactly one row');
      assert.strictEqual(rows[0].reason, 'boot_validated_check');
      assert.strictEqual(rows[0].method, 'launchd-respawn', 'no marker -> the launchd respawn the boot actually is');
      assert.strictEqual(rows[0].build, 'deadbeef');
      assert.deepStrictEqual(rows[0].validatedBoot, { verdict: 'main_ahead_of_validated', validated: V1 });
      assert.ok(lines.some((l) => l.includes('[restart-ledger]') && l.includes('boot_validated_check') && l.includes('validated=main_ahead_of_validated')), 'the ledger console line names the verdict');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('skips when the clean-shutdown marker already carried a request-time verdict (no git read)', async () => {
    const { filePath, dir } = tempLedgerFile('validated-boot-bootcheck-skip');
    try {
      const out = await ledger.recordBootValidatedCheck({
        build: 'x', repoRoot: '/tmp/repo',
        runGit: async () => { throw new Error('git must not run'); },
        prevMarker: { restartId: 'r1', request: { validatedBoot: { verdict: 'validated', validated: 'abc' } } },
        options: { filePath, logger: { log() {} } },
      });
      assert.strictEqual(out.skipped, 'request_verdict_recorded');
      assert.strictEqual(ledger.readRestartLedgerEntries({ filePath }).length, 0, 'no new row for an already-attributed boot');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("uses the restart's own method when the marker named a restartId with no request verdict", async () => {
    const { filePath, dir } = tempLedgerFile('validated-boot-bootcheck-method');
    const opts = { filePath, ...quiet };
    try {
      ledger.beginRestartReceipt({
        restartId: 'validated-boot-bootcheck-method-1', method: 'script-api', requester: { source: 'script' }, reason: 'api-restart', build: 'b1',
        guardVerdict: { blocked: false, blockers: [] },
      }, opts);
      await ledger.recordBootValidatedCheck({
        build: 'b2', repoRoot: '/tmp/repo', runGit: runGitAhead,
        prevMarker: { restartId: 'validated-boot-bootcheck-method-1', request: { requestId: 'validated-boot-bootcheck-method-1' } },
        options: opts,
      });
      const row = ledger.readRestartLedgerEntries({ filePath }).find((r) => r.reason === 'boot_validated_check');
      assert.strictEqual(row.method, 'script-api', "the restart's own method, read from its requested row");
      assert.strictEqual(row.build, 'b2');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('never throws when git fails: the row records the unreadable verdict instead', async () => {
    const { filePath, dir } = tempLedgerFile('validated-boot-bootcheck-fail');
    try {
      const verdict = await ledger.recordBootValidatedCheck({
        build: 'b3', repoRoot: '/tmp/does-not-exist',
        runGit: async () => { throw Object.assign(new Error('fatal: not a git repository'), { code: 128 }); },
        prevMarker: null, options: { filePath, logger: { log() {} } },
      });
      assert.strictEqual(verdict.verdict, 'unreadable');
      assert.strictEqual(verdict.ok, true, 'fail open: an unreadable repo never blocks');
      const row = ledger.readRestartLedgerEntries({ filePath })[0];
      assert.strictEqual(row.reason, 'boot_validated_check');
      assert.strictEqual(row.validatedBoot.verdict, 'unreadable');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

// ── Folded in from restart-external-kill.test.js ────────────────────────────────────────────────────
// Label an external SIGKILL death and name a respawn loop ONCE per window.
//
// A primary was SIGKILLed and respawned by launchd 72 times in ~2 h 22 min. Every boot's
// restart-ledger row said only "no clean-shutdown marker found at boot (signal or kill)", so the pattern
// was invisible. These tests pin the two pieces of the fix:
//   - lib/restart-ledger.js#logCtmBootLine writes
//     `external SIGKILL (no clean-shutdown marker)` when the manager reports SIGKILL, and keeps the OLD
//     reason byte-for-byte otherwise;
//   - lib/restart-health-window.js prints ONE `[restart-health] EXTERNAL-KILL LOOP ...` line per
//     600 s window, never one per boot.
//
// Nothing here reads or writes the machine's real ledger: every path is a temp dir, every manager read
// is injected, and no child process is spawned. Ids/builds are synthetic.

// The reason the boot went out with before this change; the spec requires it byte-for-byte unchanged
// for every non-SIGKILL case.
const OLD_REASON = 'no clean-shutdown marker found at boot (signal or kill)';
const LOOP_LINE_RE = /^\[restart-health\] EXTERNAL-KILL LOOP \d+ boots in 600 s \(SIGKILL from outside CTM; no CTM exit path fired\)$/;

function tempEnv(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-external-kill-${name}-`));
  const ledgerPath = path.join(dir, 'restart-ledger.jsonl');
  const env = {
    HOME: dir,
    CTM_RESTART_LEDGER_PATH: ledgerPath,
    CTM_CLEAN_SHUTDOWN_MARKER_PATH: path.join(dir, 'clean-shutdown.marker'),
    CTM_RESTART_BOOT_IDENTITY_PATH: path.join(dir, 'restart-boot-identity.json'),
  };
  return { dir, ledgerPath, env };
}

/** An injected `exec` whose stdout is what `launchctl print` would have printed. */
const execStdout = (stdout) => async () => ({ code: 0, stdout, stderr: '' });

/** Run `logCtmBootLine` with console muted, then wait for its (fire-and-forget) respawn row. */
async function bootAndAwaitRespawn(env, exec, { platform = 'darwin' } = {}) {
  const ledgerPath = env.CTM_RESTART_LEDGER_PATH;
  const before = respawnRows(ledgerPath).length;
  const originalLog = console.log;
  console.log = () => {};
  try {
    ledger.logCtmBootLine({ build: 'beef123', nodeVersion: 'v0.0.0', options: { env, platform, exec } });
  } finally { console.log = originalLog; }
  await waitFor(() => respawnRows(ledgerPath).length > before, { label: 'the launchd-respawn row' });
  return respawnRows(ledgerPath).at(-1);
}

function respawnRows(ledgerPath) {
  return ledger.readRestartLedgerEntries({ filePath: ledgerPath, limit: 100 })
    .filter((row) => row.method === 'launchd-respawn');
}

// ── Part 1: the honest reason ──────────────────────────────────────────────────────

test('a no-marker boot whose manager reports lastExitCode 137 records the external-SIGKILL reason', async () => {
  const { dir, ledgerPath, env } = tempEnv('part1');
  try {
    assert.equal(ledger.EXTERNAL_SIGKILL_REASON, 'external SIGKILL (no clean-shutdown marker)');
    const row = await bootAndAwaitRespawn(env, execStdout('state = not running\n\tlast exit code = 137\n'));
    assert.equal(row.reason, ledger.EXTERNAL_SIGKILL_REASON);
    // The old string was replaced, not truncated or merged.
    assert.equal(row.method, 'launchd-respawn');
    assert.equal(row.requester.source, 'launchd');
    assert.equal(respawnRows(ledgerPath).length, 1, 'exactly one respawn row for one boot');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('managerReportedSigkill names every SIGKILL form and nothing else (unlisted shapes)', () => {
  // macOS launchctl prints the raw wait status (`137`) or the negative-signal form (`-9`); Linux
  // systemd reports `ExecMainStatus=137`; a seam may carry the signal name outright.
  for (const manager of [
    { lastExitCode: 137 }, { lastExitCode: -9 }, { execMainStatus: 137 },
    { signal: 'SIGKILL' }, { signal: 'sigkill' },
  ]) {
    assert.equal(ledger.managerReportedSigkill(manager), true, JSON.stringify(manager));
  }
  for (const manager of [
    { lastExitCode: 0 }, { lastExitCode: -15 }, { lastExitCode: 143 }, { lastExitCode: 9 },
    { execMainStatus: 143 }, { execMainStatus: 9 }, { signal: 'SIGTERM' },
    {}, null, undefined, 'not-an-object', 7,
  ]) {
    assert.equal(ledger.managerReportedSigkill(manager), false, JSON.stringify(manager));
  }
});

test('a no-marker boot whose manager does NOT report SIGKILL keeps the old reason exactly', async () => {
  const cases = [
    { name: 'exit-0', exec: execStdout('last exit code = 0\n') },
    { name: 'exit-1', exec: execStdout('last exit code = 1\n') },
    { name: 'sigterm', exec: execStdout('last exit code = -15\n') },
    { name: 'no-manager-line', exec: execStdout('state = not running\n') },
    // The failure path of the manager read: exec rejects -> facts stay {platform} -> no kill named.
    { name: 'exec-rejects', exec: () => Promise.reject(new Error('no launchctl here')) },
  ];
  for (const { name, exec } of cases) {
    const { dir, ledgerPath, env } = tempEnv(`part2-${name}`);
    try {
      const row = await bootAndAwaitRespawn(env, exec);
      assert.equal(row.reason, OLD_REASON, `${name} keeps the old reason byte-for-byte`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

// ── Part 2: the loop line, once per window ──────────────────────────────────────────────────

test('>= 5 external-SIGKILL boots in one 600 s window print ONE loop line; a 7th adds none', () => {
  const T0 = Date.parse('2026-12-01T00:00:00.000Z');
  const { dir, ledgerPath } = tempEnv('part2');
  const lines = [];
  const logger = { log: (line) => lines.push(String(line)) };
  const options = { filePath: ledgerPath, logger };
  const setTimer = () => ({ unref() {} });
  const alert = () => {};
  const loopLines = () => lines.filter((line) => line.includes('EXTERNAL-KILL LOOP'));
  const seedKill = (atMs) => ledger.appendRestartLedgerEntry({
    method: 'launchd-respawn', requester: { source: 'launchd' },
    reason: ledger.EXTERNAL_SIGKILL_REASON, build: 'beef123',
    at: new Date(atMs).toISOString(),
  }, { filePath: ledgerPath });
  const boot = (atMs) => health.openHealthWindowAtBoot({
    build: 'beef123', bootMarker: null, options, now: () => atMs, setTimer, alert,
  });

  try {
    // Five no-marker SIGKILL boots, 1 s apart, inside the window.
    for (let i = 1; i <= 5; i += 1) seedKill(T0 + i * 1000);

    // The 6th boot: five kills fall inside its 600 s window -> exactly ONE line, and no more.
    boot(T0 + 6000);
    assert.equal(loopLines().length, 1, `one loop line, got ${JSON.stringify(loopLines())}`);
    assert.match(loopLines()[0], LOOP_LINE_RE);
    assert.ok(loopLines()[0].includes('5 boots in 600 s'), loopLines()[0]);

    // The loop notice row is the persisted evidence that keeps the NEXT process silent.
    const noticeRows = ledger.readRestartLedgerEntries({ filePath: ledgerPath, limit: 100 })
      .filter((row) => row.stage === 'restart_health_loop');
    assert.equal(noticeRows.length, 1);
    assert.equal(noticeRows[0].count, 5);
    assert.equal(noticeRows[0].windowMs, 600000);
    assert.equal(noticeRows[0].build, 'beef123');

    // The 7th boot, still inside the same window: no second line.
    seedKill(T0 + 7000);
    boot(T0 + 7000);
    assert.equal(loopLines().length, 1, 'the 7th boot adds no line');

    // A LATER window is not suppressed forever: once the first notice falls out of the trailing 600 s,
    // five fresh kills name a loop again.
    for (let i = 1; i <= 5; i += 1) seedKill(T0 + 700000 + i * 1000);
    boot(T0 + 706000);
    assert.equal(loopLines().length, 2, 'a loop in a later window is named again');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('(probe): four external-SIGKILL boots in the window are below the threshold and print nothing', () => {
  const T0 = Date.parse('2026-12-01T00:00:00.000Z');
  const { dir, ledgerPath } = tempEnv('part2-below');
  const lines = [];
  const logger = { log: (line) => lines.push(String(line)) };
  try {
    for (let i = 1; i <= 4; i += 1) {
      ledger.appendRestartLedgerEntry({
        method: 'launchd-respawn', requester: { source: 'launchd' },
        reason: ledger.EXTERNAL_SIGKILL_REASON, build: 'beef123',
        at: new Date(T0 + i * 1000).toISOString(),
      }, { filePath: ledgerPath });
    }
    health.openHealthWindowAtBoot({
      build: 'beef123', bootMarker: null, options: { filePath: ledgerPath, logger },
      now: () => T0 + 6000, setTimer: () => ({ unref() {} }), alert: () => {},
    });
    assert.equal(lines.filter((line) => line.includes('EXTERNAL-KILL LOOP')).length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('(probe): five no-marker boots that are NOT SIGKILLs never name a loop', () => {
  const T0 = Date.parse('2026-12-01T00:00:00.000Z');
  const { dir, ledgerPath } = tempEnv('part2-other-reason');
  const lines = [];
  const logger = { log: (line) => lines.push(String(line)) };
  try {
    for (let i = 1; i <= 6; i += 1) {
      ledger.appendRestartLedgerEntry({
        method: 'launchd-respawn', requester: { source: 'launchd' },
        reason: OLD_REASON, build: 'beef123',
        at: new Date(T0 + i * 1000).toISOString(),
      }, { filePath: ledgerPath });
    }
    health.openHealthWindowAtBoot({
      build: 'beef123', bootMarker: null, options: { filePath: ledgerPath, logger },
      now: () => T0 + 6000, setTimer: () => ({ unref() {} }), alert: () => {},
    });
    assert.equal(lines.filter((line) => line.includes('EXTERNAL-KILL LOOP')).length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── Failure paths of the calls this change adds ─────────────────────────────────────────────────────

test('externalKillLoopNotice reads an unreadable ledger as "no loop" and never throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-external-kill-badread-'));
  try {
    // A DIRECTORY where the ledger file should be: readRestartLedgerEntries degrades to [].
    assert.equal(health.externalKillLoopNotice({ nowMs: Date.now(), windowMs: 600000, options: { filePath: dir } }), null);
    assert.equal(health.externalKillLoopNotice({ nowMs: Date.now(), windowMs: 600000, options: { filePath: path.join(dir, 'missing.jsonl') } }), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('openHealthWindowAtBoot never throws when the loop notice write fails', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-external-kill-badwrite-'));
  const lines = [];
  const logger = { log: (line) => lines.push(String(line)) };
  try {
    // A DIRECTORY as the ledger path: the loop read degrades to [] and the notice write is a no-op,
    // so the window still opens and nothing is thrown.
    const opened = health.openHealthWindowAtBoot({
      build: 'beef123', bootMarker: null, options: { filePath: dir, logger },
      now: () => Date.now(), setTimer: () => ({ unref() {} }), alert: () => {},
    });
    assert.ok(opened && opened.windowId, 'the window still opens on a broken ledger');
    assert.equal(lines.filter((line) => line.includes('EXTERNAL-KILL LOOP')).length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

