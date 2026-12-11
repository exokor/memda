'use strict';

// Attributable restarts.
// Guards the ledger's entry shape/ordering, the requester parser, and the
// clean-shutdown marker round-trip -- the pieces apiRestartCtm / boot / the
// diagnostics route all lean on.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  assertCompleteRestartReceipt,
  appendRestartReceiptStage,
  requesterFromRequest,
  requireRestartRequester,
  guardApiRestart,
  beginRestartReceipt,
  buildRestartReceipts,
  appendRestartLedgerEntry,
  readRestartLedgerEntries,
  writeCleanShutdownMarker,
  readAndDeleteCleanShutdownMarker,
  logCtmBootLine,
  recordDbCloseTimedOut,
} = require('../lib/restart-ledger');
// The post-restart health window.
const restartHealthWindow = require('../lib/restart-health-window');

describe('restart-ledger', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restart-ledger-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('requesterFromRequest parses the X-CTM-Restart-Requester header', () => {
    const req = {
      headers: { 'x-ctm-restart-requester': 'example pid=1234 tty=/dev/ttys001 session=abc-123', 'user-agent': 'curl/8.0' },
      socket: { remoteAddress: '127.0.0.1' },
    };
    const requester = requesterFromRequest(req);
    assert.equal(requester.user, 'example');
    assert.equal(requester.pid, 1234);
    assert.equal(requester.tty, '/dev/ttys001');
    assert.equal(requester.sessionId, 'abc-123');
    assert.equal(requester.remoteAddress, '127.0.0.1', 'remoteAddress is set on every path, including the header path');
    assert.equal(requester.userAgent, 'curl/8.0', 'userAgent is set on every path, including the header path');
  });

  it('requesterFromRequest falls back to UI clientId/sessionId when no header is present', () => {
    const req = { headers: { 'user-agent': 'Mozilla/5.0' }, socket: { remoteAddress: '::1' } };
    const requester = requesterFromRequest(req, { clientId: 'web-client-1', sessionId: 'sess-9' });
    assert.equal(requester.source, 'ui');
    assert.equal(requester.clientId, 'web-client-1');
    assert.equal(requester.sessionId, 'sess-9');
    assert.equal(requester.remoteAddress, '::1');
    assert.equal(requester.userAgent, 'Mozilla/5.0');
  });

  it('requesterFromRequest reports unknown when nothing is attributable, with peer fields still recorded', () => {
    const req = { headers: { 'user-agent': 'bare-curl' }, socket: { remoteAddress: '10.0.0.5' } };
    assert.deepEqual(requesterFromRequest(req), { source: 'unknown', remoteAddress: '10.0.0.5', userAgent: 'bare-curl' });
  });

  it('requesterFromRequest tolerates a missing socket/user-agent (never throws)', () => {
    const req = { headers: {} };
    assert.deepEqual(requesterFromRequest(req), { source: 'unknown', remoteAddress: '', userAgent: '' });
  });

  describe('requireRestartRequester', () => {
    it('rejects a bare request with no header and no UI identity', () => {
      const req = { headers: {}, socket: { remoteAddress: '10.0.0.9' } };
      const result = requireRestartRequester(req, {});
      assert.equal(result.ok, false);
      assert.equal(result.status, 409);
      assert.equal(result.error, 'restart_requester_required');
      assert.equal(result.requester.source, 'rejected');
      assert.equal(result.requester.remoteAddress, '10.0.0.9');
    });

    it('accepts a request carrying the X-CTM-Restart-Requester header (restart-ctm.sh)', () => {
      const req = { headers: { 'x-ctm-restart-requester': 'example pid=99 tty=no-tty' }, socket: {} };
      const result = requireRestartRequester(req, {});
      assert.equal(result.ok, true);
      assert.equal(result.requester.user, 'example');
    });

    it('accepts a request carrying a UI clientId', () => {
      const req = { headers: {}, socket: {} };
      const result = requireRestartRequester(req, { clientId: 'web-client-2' });
      assert.equal(result.ok, true);
      assert.equal(result.requester.source, 'ui');
      assert.equal(result.requester.clientId, 'web-client-2');
    });
  });

  describe('guardApiRestart', () => {
    function fakeRes() {
      return {
        statusCode: null,
        headers: null,
        body: null,
        writeHead(code, headers) { this.statusCode = code; this.headers = headers; },
        end(body) { this.body = body; },
      };
    }

    it('rejects an unattributed restart with 409 and ledgers the rejection before any onAccept work', () => {
      const filePath = path.join(dir, 'restart-ledger.jsonl');
      const req = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
      const res = fakeRes();
      const reqUrl = new URL('http://localhost/api/restart/ctm');
      let accepted = false;
      const rejected = guardApiRestart(req, res, reqUrl, {
        build: 'buildsha',
        onAccept: () => { accepted = true; },
        ledgerOptions: { filePath, logger: { log: () => {} } },
      });
      assert.equal(rejected, true);
      assert.equal(accepted, false, 'onAccept must never run for a rejected request');
      assert.equal(res.statusCode, 409);
      const parsed = JSON.parse(res.body);
      assert.equal(parsed.error, 'restart_requester_required');
      assert.match(parsed.hint, /X-CTM-Restart-Requester/);

      const [entry] = readRestartLedgerEntries({ filePath });
      assert.equal(entry.requester.source, 'rejected');
      assert.equal(entry.requester.remoteAddress, '127.0.0.1');
      assert.equal(entry.build, 'buildsha');
    });

    it('proceeds and calls onAccept when the request carries the requester header', () => {
      const filePath = path.join(dir, 'restart-ledger.jsonl');
      const req = { headers: { 'x-ctm-restart-requester': 'example pid=1 tty=no-tty' }, socket: {} };
      const res = fakeRes();
      const reqUrl = new URL('http://localhost/api/restart/memda');
      let acceptedRequester = null;
      const rejected = guardApiRestart(req, res, reqUrl, {
        onAccept: (requester) => { acceptedRequester = requester; },
        ledgerOptions: { filePath, logger: { log: () => {} } },
      });
      assert.equal(rejected, false);
      assert.equal(res.statusCode, null, 'no response is written on the accepted path');
      assert.equal(acceptedRequester.user, 'example');
    });

    it('proceeds when the request carries a UI clientId query param (restart-ctm.sh unaffected, covered separately)', () => {
      const req = { headers: {}, socket: {} };
      const res = fakeRes();
      const reqUrl = new URL('http://localhost/api/restart/ctm?clientId=web-client-3');
      const rejected = guardApiRestart(req, res, reqUrl, {});
      assert.equal(rejected, false);
    });
  });

  it('appends a ledger entry with the full required shape', () => {
    const filePath = path.join(dir, 'restart-ledger.jsonl');
    appendRestartLedgerEntry({
      method: 'api',
      requester: { source: 'ui', clientId: 'c1' },
      reason: 'user clicked restart',
      force: false,
      guardVerdict: { blocked: false, blockers: [] },
      build: 'deadbeef',
    }, { filePath, logger: { log: () => {} } });

    const entries = readRestartLedgerEntries({ filePath });
    assert.equal(entries.length, 1);
    const [entry] = entries;
    assert.ok(entry.at, 'entry has a timestamp');
    assert.equal(entry.method, 'api');
    assert.deepEqual(entry.requester, { source: 'ui', clientId: 'c1' });
    assert.equal(entry.reason, 'user clicked restart');
    assert.equal(entry.force, false);
    assert.deepEqual(entry.guardVerdict, { blocked: false, blockers: [] });
    assert.equal(entry.build, 'deadbeef');
  });

  it('preserves append ordering across multiple entries', () => {
    const filePath = path.join(dir, 'restart-ledger.jsonl');
    const logger = { log: () => {} };
    appendRestartLedgerEntry({ method: 'api', reason: 'first' }, { filePath, logger });
    appendRestartLedgerEntry({ method: 'script-api', reason: 'second' }, { filePath, logger });
    appendRestartLedgerEntry({ method: 'script-kickstart', reason: 'third' }, { filePath, logger });

    const entries = readRestartLedgerEntries({ filePath });
    assert.deepEqual(entries.map((e) => e.reason), ['first', 'second', 'third']);
  });

  it('a 409 refusal is ledgered with guardVerdict.blocked=true', () => {
    const filePath = path.join(dir, 'restart-ledger.jsonl');
    appendRestartLedgerEntry({
      method: 'api',
      requester: { source: 'unknown' },
      reason: '',
      force: false,
      guardVerdict: { blocked: true, blockers: [{ id: 's1', status: 'running' }] },
      build: 'abc123',
    }, { filePath, logger: { log: () => {} } });

    const [entry] = readRestartLedgerEntries({ filePath });
    assert.equal(entry.guardVerdict.blocked, true);
    assert.equal(entry.guardVerdict.blockers.length, 1);
  });

  it('a script-kickstart entry ledgers its reason (never silent)', () => {
    const filePath = path.join(dir, 'restart-ledger.jsonl');
    appendRestartLedgerEntry({
      method: 'script-kickstart',
      requester: { source: 'script', user: 'example' },
      reason: 'parked',
      force: false,
    }, { filePath, logger: { log: () => {} } });

    const [entry] = readRestartLedgerEntries({ filePath });
    assert.equal(entry.method, 'script-kickstart');
    assert.equal(entry.reason, 'parked');
  });

  it('readRestartLedgerEntries returns [] for a missing file', () => {
    const filePath = path.join(dir, 'does-not-exist.jsonl');
    assert.deepEqual(readRestartLedgerEntries({ filePath }), []);
  });

  it('marker round-trips inFlight, slices to 200, omits non-array', () => {
    const filePath = path.join(dir, 'clean-shutdown-inflight.marker');
    writeCleanShutdownMarker({ exitCode: 42, reason: 'api-restart', inFlight: [{ id: 'a', since: 123, source: 'turn' }, { id: 'b' }] }, { filePath });
    assert.deepEqual(readAndDeleteCleanShutdownMarker({ filePath }).inFlight, [
      { id: 'a', since: 123, source: 'turn' }, { id: 'b', since: null, source: '' },
    ]);
    const many = Array.from({ length: 250 }, (_, i) => ({ id: 's' + i, since: i + 1, source: 'turn' }));
    writeCleanShutdownMarker({ exitCode: 42, reason: 'x', inFlight: many }, { filePath });
    assert.equal(readAndDeleteCleanShutdownMarker({ filePath }).inFlight.length, 200);
    writeCleanShutdownMarker({ exitCode: 42, reason: 'x', inFlight: 'nope' }, { filePath });
    assert.equal('inFlight' in readAndDeleteCleanShutdownMarker({ filePath }), false);
  });

  it('clean-shutdown marker round-trips and self-deletes', () => {
    const filePath = path.join(dir, 'clean-shutdown.marker');
    writeCleanShutdownMarker({ exitCode: 42, reason: 'api-restart' }, { filePath });
    assert.ok(fs.existsSync(filePath));

    const record = readAndDeleteCleanShutdownMarker({ filePath });
    assert.equal(record.exitCode, 42);
    assert.equal(record.reason, 'api-restart');
    assert.equal(fs.existsSync(filePath), false, 'marker is deleted on read');
  });

  it('readAndDeleteCleanShutdownMarker returns null when the marker is absent (prev=unclean)', () => {
    const filePath = path.join(dir, 'no-marker-here.marker');
    assert.equal(readAndDeleteCleanShutdownMarker({ filePath }), null);
  });

  it('reconstructs one complete cross-process restart receipt from ordered stages', () => {
    const filePath = path.join(dir, 'restart-ledger.jsonl');
    const logger = { log: () => {} };
    const started = beginRestartReceipt({
      restartId: 'restart-fixture-1',
      method: 'api',
      requester: { source: 'ui', clientId: 'client-1' },
      reason: 'user-request',
      force: false,
      guardVerdict: { blocked: false, blockers: [] },
      build: 'old-build',
      oldPid: 101,
      trace: { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', parentSpanId: '00f067aa0ba902b7' },
    }, { filePath, logger });
    appendRestartReceiptStage(started.restartId, 'quiesced', {
      quiesce: { checkpoint: 'completed', connections: 2, children: 1 },
    }, { filePath, logger });
    appendRestartReceiptStage(started.restartId, 'old_process_exiting', {
      oldPid: 101, exitCause: 'exit-42',
    }, { filePath, logger });
    appendRestartReceiptStage(started.restartId, 'new_process_started', {
      oldPid: 101, newPid: 202, build: 'new-build',
    }, { filePath, logger });
    appendRestartReceiptStage(started.restartId, 'ready', {
      newPid: 202, build: 'new-build', readiness: { ok: true, source: 'listener' },
      rollback: { verdict: 'not_required' },
    }, { filePath, logger });

    const [receipt] = buildRestartReceipts(readRestartLedgerEntries({ filePath }));
    assert.equal(receipt.restartId, 'restart-fixture-1');
    assert.equal(receipt.verdict, 'restarted');
    assert.equal(receipt.request.build, 'old-build');
    assert.equal(receipt.quiesce.checkpoint, 'completed');
    assert.equal(receipt.oldProcess.pid, 101);
    assert.equal(receipt.oldProcess.exitCause, 'exit-42');
    assert.equal(receipt.newProcess.pid, 202);
    assert.equal(receipt.newProcess.build, 'new-build');
    assert.equal(receipt.readiness.ok, true);
    assert.equal(receipt.rollback.verdict, 'not_required');
    assert.equal(receipt.trace.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
    assert.doesNotThrow(() => assertCompleteRestartReceipt(receipt));
    const missingQuiesce = buildRestartReceipts(
      readRestartLedgerEntries({ filePath }).filter((entry) => entry.stage !== 'quiesced'),
    )[0];
    assert.throws(
      () => assertCompleteRestartReceipt(missingQuiesce),
      /missing restart stage: quiesced/,
    );
  });

  // ── The recovery script's force-kill row ──
  // The recovery script's force-kill is a SHELL-written ledger line (one `printf … >> "$ledger"`,
  // below): the reader must accept it as-is, and the receipt must say the old process did not exit
  // on its own.
  it('a shell-written old_process_force_killed row yields oldProcess.exitCause = force-killed', () => {
    const filePath = path.join(dir, 'restart-ledger.jsonl');
    fs.appendFileSync(filePath, [
      // The discarded `old_process_exiting` stage the wedged process DID write, with its own cause…
      JSON.stringify({
        at: '2026-11-10T00:25:40.301Z', method: 'api', restartId: 'restart-wedge-1',
        stage: 'old_process_exiting', oldPid: 28458, exitCause: 'exit-42',
      }),
      // …then the exact line lib/launchd-recovery.js's printf writes when the kill fires.
      '{"at":"2026-11-10T00:26:00.301Z","method":"api","restartId":"restart-wedge-1",'
        + '"stage":"old_process_force_killed","oldPid":28458,"exitCause":"force-killed","graceSec":10}',
    ].join('\n') + '\n');

    const [receipt] = buildRestartReceipts(readRestartLedgerEntries({ filePath }));
    assert.equal(receipt.restartId, 'restart-wedge-1');
    assert.equal(receipt.oldProcess.pid, 28458);
    assert.equal(receipt.oldProcess.exitCause, 'force-killed', 'the kill wins over the process\' own exitCause');
    assert.ok(receipt.stages.some((row) => row.stage === 'old_process_force_killed'));
  });

  it('without the new stage the existing fixtures keep their own exitCause', () => {
    const filePath = path.join(dir, 'restart-ledger.jsonl');
    fs.appendFileSync(filePath, JSON.stringify({
      at: '2026-10-13T15:57:01.798Z', method: 'api', restartId: 'restart-b21b664b',
      stage: 'old_process_exiting', oldPid: 101, exitCause: 'teardown-deadline',
    }) + '\n');
    const [receipt] = buildRestartReceipts(readRestartLedgerEntries({ filePath }));
    assert.equal(receipt.oldProcess.exitCause, 'teardown-deadline');
  });

  it('appendRestartReceiptStage accepts the new stage (VALID_STAGES)', () => {
    const filePath = path.join(dir, 'restart-ledger.jsonl');
    appendRestartReceiptStage('restart-wedge-2', 'old_process_force_killed', {
      oldPid: 4242, exitCause: 'force-killed',
    }, { filePath, logger: { log: () => {} } });
    const [entry] = readRestartLedgerEntries({ filePath });
    assert.equal(entry.stage, 'old_process_force_killed');
    assert.equal(entry.oldPid, 4242);
    assert.equal(entry.restartId, 'restart-wedge-2');
  });

  it('clean-shutdown marker preserves restart identity into the next process', () => {
    const filePath = path.join(dir, 'clean-shutdown.marker');
    writeCleanShutdownMarker({
      exitCode: 42,
      reason: 'api-restart',
      restartId: 'restart-fixture-2',
      oldPid: 303,
      request: { build: 'old-build' },
      trace: { traceId: '4bf92f3577b34da6a3ce929d0e0e4736' },
    }, { filePath });
    const marker = readAndDeleteCleanShutdownMarker({ filePath });
    assert.equal(marker.restartId, 'restart-fixture-2');
    assert.equal(marker.oldPid, 303);
    assert.equal(marker.request.build, 'old-build');
    assert.equal(marker.trace.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  });

  it('a terminal readiness failure carries an explicit rollback disposition', () => {
    const filePath = path.join(dir, 'restart-ledger.jsonl');
    const logger = { log: () => {} };
    const started = beginRestartReceipt({
      restartId: 'restart-failed-1', method: 'api', requester: { source: 'script' },
      reason: 'fixture', build: 'candidate', oldPid: 404,
    }, { filePath, logger });
    appendRestartReceiptStage(started.restartId, 'failed', {
      readiness: { ok: false, source: 'restart-ctm.sh', reason: 'health_timeout' },
      rollback: { verdict: 'not_available', reason: 'restart_does_not_switch_artifact' },
      error: { code: 'CTM_RESTART_HEALTH_TIMEOUT' },
    }, { filePath, logger });
    const [receipt] = buildRestartReceipts(readRestartLedgerEntries({ filePath }));
    assert.equal(receipt.verdict, 'failed');
    assert.equal(receipt.readiness.reason, 'health_timeout');
    assert.equal(receipt.rollback.verdict, 'not_available');
    assert.doesNotThrow(() => assertCompleteRestartReceipt(receipt));
  });

  it('a caller-supplied trace/quiesce/readiness/rollback/error detail is bounded before it is ledgered', () => {
    const filePath = path.join(dir, 'restart-ledger.jsonl');
    const logger = { log: () => {} };
    const started = beginRestartReceipt({
      restartId: 'restart-bounded-1', method: 'api', requester: { source: 'script' },
      reason: 'fixture', build: 'candidate', oldPid: 1,
    }, { filePath, logger });
    const hugeString = 'x'.repeat(10_000);
    const hugeArray = Array.from({ length: 500 }, (_, i) => `item-${i}`);
    appendRestartReceiptStage(started.restartId, 'failed', {
      trace: { traceId: hugeString, notes: hugeArray },
      quiesce: { checkpoint: hugeString },
      readiness: { reason: hugeString },
      rollback: { reason: hugeString, extra: hugeArray },
      error: { message: hugeString },
    }, { filePath, logger });
    const [entry] = readRestartLedgerEntries({ filePath }).filter((row) => row.stage === 'failed');
    assert.ok(entry.trace.traceId.length <= 160, 'string fields are sliced to 160 chars');
    assert.ok(entry.trace.notes.length <= 10, 'array fields are capped to 10 entries');
    assert.ok(entry.quiesce.checkpoint.length <= 160);
    assert.ok(entry.readiness.reason.length <= 160);
    assert.ok(entry.rollback.reason.length <= 160);
    assert.ok(entry.rollback.extra.length <= 10);
    assert.ok(entry.error.message.length <= 160);
  });

  it('a foreign/malformed clean-shutdown marker cannot throw the boot line', () => {
    const markerPath = path.join(dir, 'clean-shutdown.marker');
    const ledgerPath = path.join(dir, 'restart-ledger.jsonl');
    // Written directly (not via writeCleanShutdownMarker, which already
    // validates restartId) to simulate a marker from a foreign/older writer
    // or a hand-edited file -- an invalid restartId must not reach
    // appendRestartReceiptStage's throw-on-invalid-id path from the boot line.
    fs.writeFileSync(markerPath, JSON.stringify({
      at: new Date().toISOString(),
      exitCode: 42,
      reason: 'api-restart',
      restartId: 'not a valid id!!',
    }));
    // Marker path and ledger path resolve independently off env (matching real
    // server.js usage), never off the same options.filePath key.
    const env = { CTM_CLEAN_SHUTDOWN_MARKER_PATH: markerPath, CTM_RESTART_LEDGER_PATH: ledgerPath };
    const logs = [];
    const originalLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    try {
      assert.doesNotThrow(() => logCtmBootLine({
        build: 'candidate',
        nodeVersion: 'v99',
        options: { env, logger: { log: () => {} } },
      }));
    } finally {
      console.log = originalLog;
    }
    assert.ok(logs.some((line) => line.includes('[boot] build=candidate')), 'the boot line still prints');
    assert.equal(fs.existsSync(markerPath), false, 'the marker is still consumed even when its restartId is invalid');
  });

  // _closeDbWorkers ledgers a `db_close_timed_out` stage for
  // any worker close() that didn't come back `closed: 'clean'` -- the evidence
  // the wedge investigation had none of. Not restart-receipt-scoped
  // (no restartId): the plain `shutdown` path this also runs on has no
  // in-flight restart, so the helper must not require one.
  it('recordDbCloseTimedOut ledgers a db_close_timed_out stage with the close-result fields', () => {
    const filePath = path.join(dir, 'restart-ledger.jsonl');
    const logger = { log: () => {} };
    recordDbCloseTimedOut({
      worker: 'ctm-db-worker',
      closed: 'timed_out',
      active: { op: 'testHoldWriteLock', requestId: 7, ageMs: 2100 },
      pending: 1,
      queueDepths: { urgent: 0, high: 2, low: 0 },
      durationMs: 503,
    }, { filePath, logger });
    const [entry] = readRestartLedgerEntries({ filePath }).filter((row) => row.stage === 'db_close_timed_out');
    assert.ok(entry, 'a db_close_timed_out stage was appended');
    assert.equal(entry.quiesce.worker, 'ctm-db-worker');
    assert.equal(entry.quiesce.active.op, 'testHoldWriteLock');
    assert.equal(entry.quiesce.active.requestId, 7);
    assert.equal(entry.quiesce.active.ageMs, 2100);
    assert.equal(entry.quiesce.pending, 1);
    assert.deepEqual(entry.quiesce.queueDepths, { urgent: 0, high: 2, low: 0 });
    assert.equal(entry.quiesce.durationMs, 503);
  });

  it('recordDbCloseTimedOut never throws even without a restartId (the plain shutdown path has none)', () => {
    const filePath = path.join(dir, 'restart-ledger.jsonl');
    assert.doesNotThrow(() => recordDbCloseTimedOut({
      worker: 'ctm-db-maintenance-worker',
      closed: 'post_failed',
    }, { filePath, logger: { log: () => {} } }));
    const [entry] = readRestartLedgerEntries({ filePath }).filter((row) => row.stage === 'db_close_timed_out');
    assert.ok(entry);
    assert.equal(entry.restartId, undefined, 'no restartId is required or fabricated');
  });

  // ── adoption.proxy: the model proxy's restart outcome ──
  // The restore_complete row carries the model proxy's own restart outcome as ONE nested key
  // (`adoption.proxy`), so a post-deploy restart says whether the proxy was adopted, handed off
  // or respawned -- and how many streams were open when the previous one exited.
  const PROXY_ROW_KEYS = ['action', 'reason', 'pid', 'generation', 'openStreamsAtExit', 'handoffMs', 'drainForcedCuts',
    'previousPid', 'previousExitAt'];
  const proxyRow = {
    action: 'spawn', reason: 'spawn', pid: 4321, generation: 1, openStreamsAtExit: 2, handoffMs: null,
    drainForcedCuts: null, previousPid: 31337, previousExitAt: '2026-10-22T00:00:00.000Z',
  };

  it('a restore_complete row round-trips the 9-key adoption.proxy object through boundedRecordDetail', () => {
    const filePath = path.join(dir, 'restart-ledger.jsonl');
    const logger = { log: () => {} };
    const started = beginRestartReceipt({
      restartId: 'restart-proxy-row-1', method: 'launchd-respawn', requester: { source: 'launchd' },
      reason: 'restore complete', force: false, guardVerdict: { blocked: false, blockers: [] },
      build: 'candidate', oldPid: 31337,
    }, { filePath, logger });
    appendRestartReceiptStage(started.restartId, 'restore_complete', {
      newPid: 4321, build: 'candidate',
      adoption: { willAdopt: [], willHandoff: [], willRevive: [], proxy: proxyRow },
    }, { filePath, logger });

    const [entry] = readRestartLedgerEntries({ filePath }).filter((row) => row.stage === 'restore_complete');
    assert.ok(entry, 'the restore_complete row was appended');
    assert.deepEqual(Object.keys(entry.adoption.proxy), PROXY_ROW_KEYS);
    assert.deepEqual(entry.adoption.proxy, proxyRow);
    // The producer's own shape is the same 9 keys, so an expression of it lands under the cap too.
    const produced = require('../lib/oauth-proxy-supervisor').lastRestartOutcome();
    assert.deepEqual(Object.keys(produced), PROXY_ROW_KEYS);
  });

  it('start() consumes a previous exit record into lastRestartOutcome() exactly once', async (t) => {
    const { pickPortNumber } = require('../tests/helpers/server-fixture');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-record-'));
    const proxyDir = path.join(dataDir, 'oauth-proxy');
    fs.mkdirSync(proxyDir, { mode: 0o700 });
    const recordPath = path.join(proxyDir, 'last-exit.json');
    fs.writeFileSync(recordPath, JSON.stringify({
      v: 1, at: '2026-10-22T00:00:00.000Z', pid: 31337, reason: 'SIGTERM', openStreams: 3,
    }), { mode: 0o600 });

    const supervisor = require('../lib/oauth-proxy-supervisor');
    t.after(() => {
      try { supervisor.stop(); } catch { /* expected: already stopped at teardown */ }
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const port = await pickPortNumber();
    const started = supervisor.start({ port, dataDir });
    assert.equal(started.ok, true, JSON.stringify(started));
    // A record-less start() asks the
    // port holder first, so the spawn -- and the record read+clear it kicks off -- land asynchronously.
    await supervisor._internals._adoptionPromise;
    assert.equal(supervisor.lastRestartOutcome().action, 'spawn');
    await supervisor._internals._exitRecordLoad;

    const outcome = supervisor.lastRestartOutcome();
    assert.deepEqual(Object.keys(outcome), PROXY_ROW_KEYS);
    assert.equal(outcome.action, 'spawn');
    assert.equal(outcome.pid, supervisor._internals._child.pid, 'the new child is the one this start() spawned');
    assert.equal(outcome.openStreamsAtExit, 3);
    assert.equal(outcome.previousPid, 31337);
    assert.equal(outcome.previousExitAt, '2026-10-22T00:00:00.000Z');
    assert.equal(fs.existsSync(recordPath), false, 'one exit is reported once');
    // A second read of the same (now absent) record reports nothing rather than the stale numbers.
    assert.equal(supervisor.lastRestartOutcome().openStreamsAtExit, 3,
      'the value read at spawn time stays in module memory for the ledger row');
  });

  // ── The post-restart health
  //    window. The module is exercised through its own seams (fake clock, fake timer,
  //    injected alert, temp ledger): nothing here binds a socket, restarts a process or reads the
  //    real ~/.memda ledger.
  describe('restart-health-window', () => {
    const T0 = Date.parse('2026-12-01T00:00:00.000Z');
    /** A `setTimer` that captures the blessing callback instead of arming a real timer. */
    const captureTimers = () => {
      const timers = [];
      return { timers, setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; } };
    };
    const rowsOf = (filePath) => readRestartLedgerEntries({ filePath, limit: 100 }).filter((row) => row.stage === 'health_window');

    it('an unclean exit inside an open window of the same build records boot_failed and alerts exactly once', () => {
      const filePath = path.join(dir, 'restart-ledger.jsonl');
      const options = { filePath, logger: { log: () => {} } };
      const { timers, setTimer } = captureTimers();
      const alerts = [];
      const alert = (payload) => alerts.push(payload);

      const opened = restartHealthWindow.openHealthWindowAtBoot({
        build: 'aaaaaaa1', pid: 100, bootMarker: null, options, now: () => T0, setTimer, alert,
      });
      assert.ok(opened && opened.windowId, 'a window opens');
      assert.equal(opened.windowMs, 600000, 'the default window is 600 s');
      assert.equal(rowsOf(filePath).filter((row) => row.outcome === 'opened').length, 1);

      // Boot 2: the previous process died uncleanly (no marker) INSIDE the window, same build.
      restartHealthWindow.openHealthWindowAtBoot({
        build: 'aaaaaaa1', pid: 200, bootMarker: null, options, now: () => T0 + 1000, setTimer, alert,
      });
      const failed = rowsOf(filePath).filter((row) => row.outcome === 'boot_failed');
      assert.equal(failed.length, 1);
      assert.equal(failed[0].build, 'aaaaaaa1');
      assert.equal(failed[0].reason, 'respawn_same_build', 'the same build respawned');
      assert.equal(failed[0].alerted, true);
      assert.equal(alerts.length, 1, 'exactly one alert for the failed sha');
      assert.equal(alerts[0].sha, 'aaaaaaa1');
      assert.equal(alerts[0].reason, 'respawn_same_build');

      // Boot 3: unclean again — closes its own window boot_failed, but does NOT alert again.
      restartHealthWindow.openHealthWindowAtBoot({
        build: 'aaaaaaa1', pid: 300, bootMarker: null, options, now: () => T0 + 2000, setTimer, alert,
      });
      assert.equal(rowsOf(filePath).filter((row) => row.outcome === 'boot_failed').length, 2);
      assert.equal(alerts.length, 1, 'a second unclean boot of the same sha never alerts twice');
      // The window still arms its blessing timer on every boot.
      assert.equal(timers.length, 3);
    });

    it('a different build is fatal_exit; a self-watchdog shutdown is boot_watchdog_fatal', () => {
      const filePath = path.join(dir, 'restart-ledger.jsonl');
      const options = { filePath, logger: { log: () => {} } };
      const { setTimer } = captureTimers();
      const alerts = [];
      const alert = (payload) => alerts.push(payload);

      restartHealthWindow.openHealthWindowAtBoot({ build: 'dddddd01', pid: 1, bootMarker: null, options, now: () => T0, setTimer, alert });
      restartHealthWindow.openHealthWindowAtBoot({ build: 'eeeeee02', pid: 2, bootMarker: null, options, now: () => T0 + 1000, setTimer, alert });
      let failed = rowsOf(filePath).filter((row) => row.outcome === 'boot_failed');
      assert.equal(failed[0].build, 'dddddd01');
      assert.equal(failed[0].reason, 'fatal_exit', 'an unclean exit onto a DIFFERENT build is a fatal exit');

      restartHealthWindow.openHealthWindowAtBoot({ build: 'ffff0003', pid: 3, bootMarker: null, options, now: () => T0 + 2000, setTimer, alert });
      restartHealthWindow.openHealthWindowAtBoot({
        build: 'ffff0003', pid: 4, bootMarker: { reason: 'self-restart:fd-leak', exitCode: 42 }, options, now: () => T0 + 3000, setTimer, alert,
      });
      failed = rowsOf(filePath).filter((row) => row.outcome === 'boot_failed');
      assert.equal(failed[failed.length - 1].reason, 'boot_watchdog_fatal', 'a self-watchdog restart inside the window is a failure signal');
      assert.equal(alerts.length, 3);
      assert.equal(alerts[2].reason, 'boot_watchdog_fatal');
    });

    it('the window timer records blessed; a clean requested restart inside the window records superseded', () => {
      const filePath = path.join(dir, 'restart-ledger.jsonl');
      const options = { filePath, logger: { log: () => {} } };
      const { timers, setTimer } = captureTimers();

      restartHealthWindow.openHealthWindowAtBoot({ build: 'bbbbbbb1', pid: 1, bootMarker: null, options, now: () => T0, setTimer, alert: () => {} });
      assert.equal(timers.length, 1);
      timers[0].fn(); // the process lived to the timer -> blessed
      assert.equal(rowsOf(filePath).filter((row) => row.outcome === 'blessed').length, 1);

      // A NEW window, then a clean, requested restart (the API wrote a clean-shutdown marker) inside it.
      restartHealthWindow.openHealthWindowAtBoot({ build: 'bbbbbbb2', pid: 2, bootMarker: null, options, now: () => T0 + 1000, setTimer, alert: () => {} });
      restartHealthWindow.openHealthWindowAtBoot({
        build: 'bbbbbbb3', pid: 3, bootMarker: { reason: 'api-restart', restartId: 'restart-clean-1' }, options, now: () => T0 + 2000, setTimer, alert: () => {},
      });
      const superseded = rowsOf(filePath).filter((row) => row.outcome === 'superseded');
      assert.equal(superseded.length, 1, 'a clean requested restart is not a boot failure');
      assert.equal(superseded[0].build, 'bbbbbbb2');
      assert.equal(rowsOf(filePath).filter((row) => row.outcome === 'boot_failed').length, 0);
    });

    it('a window whose process outlived the window closes blessed/closed_late, never boot_failed', () => {
      const filePath = path.join(dir, 'restart-ledger.jsonl');
      const options = { filePath, logger: { log: () => {} } };
      const { setTimer } = captureTimers();
      restartHealthWindow.openHealthWindowAtBoot({ build: 'b0000001', pid: 1, bootMarker: null, options, now: () => T0, setTimer, alert: () => {} });
      // The next boot arrives PAST windowMs + slack, with no clean marker (a late unclean exit).
      const late = T0 + restartHealthWindow.DEFAULT_WINDOW_MS + restartHealthWindow.HEALTH_WINDOW_SLACK_MS + 1;
      restartHealthWindow.openHealthWindowAtBoot({ build: 'b0000001', pid: 2, bootMarker: null, options, now: () => late, setTimer, alert: () => {} });
      const closed = rowsOf(filePath).filter((row) => row.outcome !== 'opened' && row.build === 'b0000001');
      assert.equal(closed.length, 1);
      assert.equal(closed[0].outcome, 'blessed', 'the process lived past the window');
      assert.equal(closed[0].reason, 'closed_late');
      assert.equal(rowsOf(filePath).filter((row) => row.outcome === 'boot_failed').length, 0);
    });

    it('CTM_RESTART_HEALTH_WINDOW=0 opens nothing; the default is ON', () => {
      const filePath = path.join(dir, 'restart-ledger.jsonl');
      const env = { CTM_RESTART_HEALTH_WINDOW: '0' };
      assert.equal(restartHealthWindow.isHealthWindowOn(env), false);
      assert.equal(restartHealthWindow.isHealthWindowOn({}), true, 'unset is ON');
      assert.equal(restartHealthWindow.isHealthWindowOn({ CTM_RESTART_HEALTH_WINDOW: '1' }), true);
      // The boot wiring is exactly `if (isHealthWindowOn(env)) openHealthWindowAtBoot(...)`.
      if (restartHealthWindow.isHealthWindowOn(env)) {
        restartHealthWindow.openHealthWindowAtBoot({ build: 'ccccccc1', options: { filePath, env }, now: () => T0, setTimer: () => ({ unref() {} }), alert: () => {} });
      }
      assert.equal(rowsOf(filePath).length, 0, 'the kill switch opens no window');
      // CTM_RESTART_HEALTH_WINDOW_MS accepts only a positive integer; everything else is 600 s.
      assert.equal(restartHealthWindow.healthWindowMs({}), 600000);
      assert.equal(restartHealthWindow.healthWindowMs({ CTM_RESTART_HEALTH_WINDOW_MS: '1234' }), 1234);
      assert.equal(restartHealthWindow.healthWindowMs({ CTM_RESTART_HEALTH_WINDOW_MS: '0' }), 600000);
      assert.equal(restartHealthWindow.healthWindowMs({ CTM_RESTART_HEALTH_WINDOW_MS: '-1' }), 600000);
      assert.equal(restartHealthWindow.healthWindowMs({ CTM_RESTART_HEALTH_WINDOW_MS: 'nope' }), 600000);
    });

    it('readHealthWindowOutcome returns the latest closing outcome for a build prefix (and honours sinceMs)', () => {
      const filePath = path.join(dir, 'restart-ledger.jsonl');
      const options = { filePath, logger: { log: () => {} } };
      const { timers, setTimer } = captureTimers();
      restartHealthWindow.openHealthWindowAtBoot({ build: 'abcdef1234567890', pid: 1, bootMarker: null, options, now: () => T0, setTimer, alert: () => {} });
      // No closing row yet -> null (an open window is not an outcome).
      assert.equal(restartHealthWindow.readHealthWindowOutcome({ build: 'abcdef1', options }), null);
      timers[0].fn();
      const outcome = restartHealthWindow.readHealthWindowOutcome({ build: 'abcdef1', options });
      assert.equal(outcome.outcome, 'blessed');
      assert.equal(outcome.build, 'abcdef1234567890');
      assert.ok(outcome.windowId);
      // A sinceMs after the row hides it; a build that does not match returns null.
      assert.equal(restartHealthWindow.readHealthWindowOutcome({ build: 'abcdef1', sinceMs: T0 + 10000, options }), null);
      assert.equal(restartHealthWindow.readHealthWindowOutcome({ build: '9999999', options }), null);
    });
  });
});
