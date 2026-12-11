'use strict';
// @test-inputs: ../lib/landing/stream-red.js ../lib/landing/fix-request.js ../lib/landing/failure-identity.js ../lib/landing/failure-attribution.js ../lib/landing/fence-status.js ../lib/landing/never-block-settle.js ../lib/landing/merge-first.js ../lib/landing/triage.js ../lib/landing/gate.js ../lib/landing-fix-sessions/parts/01-code-red.js
//
// "Stream verify reds" — the post-merge verifier writes its `quarantine_fix` fix-request only AFTER the
// whole gate ends (~85 min of dead time on a long run), while the red-fixer's 30 s tick already spawns from
// ANY open request file. `lib/landing/stream-red.js` fixes that by scanning the run's own gate log on every
// verifier tick and minting a PROVISIONAL request the moment one phase finished red.
//
// Everything here is a scratch world under `os.tmpdir()` (nothing touches the real landing dir). The gate is
// NEVER spawned: `gate.runGate` is stubbed for the one case that needs an in-flight run, and every other
// case calls `stream-red.js` directly on fixture logs built IN this file.
//
// The unit keys the stream writes must be BYTE-IDENTICAL to the ones the end settle builds — that identity
// is the whole point (an identical key makes `writeFixRequest` reuse the same request instead of writing a
// second one), so the C3 cases assert it rather than trusting it.

const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const streamRed = require('../lib/landing/stream-red');
const fixRequest = require('../lib/landing/fix-request');
const failureIdentity = require('../lib/landing/failure-identity');
const fenceStatus = require('../lib/landing/fence-status');
const neverBlockSettle = require('../lib/landing/never-block-settle');
const mergeFirst = require('../lib/landing/merge-first');
const triage = require('../lib/landing/triage');
const gate = require('../lib/landing/gate');
// `planFixer` is reached through the split ENTRY (`lib/landing-fix-sessions.js`), never the part directly:
// the part reads its flag defaults off the shared `S` object (`landing-fix-sessions/state.js`), which the
// entry's `init/01.js` populates as it loads. A direct `require('./parts/01-code-red')` would leave `S`
// empty and `S.intFlag` undefined.
const { planFixer } = require('../lib/landing-fix-sessions');
const { waitFor } = require('../../../tools/wait-for');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const CTM_DIR = projectDirs().ctm;
// The phase the fixture logs run under. An UNKNOWN-to-`PHASE_LAUNCHER_DIRS` phase falls back to the
// `test-suite` label's project (the ctm dir), and a row that already carries that dir is never prefixed —
// so the file strings below land in the settle's unit keys unchanged.
const PHASE = 'ctm-tests';
const U = `${CTM_DIR}/tests/stream-red-u.test.js`;
const V = `${CTM_DIR}/tests/stream-red-v.test.js`;
const W = `${CTM_DIR}/tests/stream-red-w.test.js`;
// The six-phase case names its phases after a run's, so each
// phase's own files get their own names.
const U2 = `${CTM_DIR}/tests/stream-red-u2.test.js`;
const V2 = `${CTM_DIR}/tests/stream-red-v2.test.js`;
const W2 = `${CTM_DIR}/tests/stream-red-w2.test.js`;
// The gate's own `failing:` instant, in the shape a real log printed it.
const AT = '2026-11-30T03:03:12Z';

const {
  mkWorld, commitFile, advanceTarget, runOk, landingDir, cleanup, killChildren,
} = require('./helpers/landing-world').createWorldRegistry();

// Scratch roots this file creates — removed by ITS OWN `after`, never by a global sweep.
const roots = [];
function tmpRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-red-'));
  roots.push(dir);
  return dir;
}

after(() => {
  for (const dir of roots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: best-effort scratch cleanup in tests */
    }
  }
});

// No `process.env` at module top level. A landing test pins the legacy gate shape.
const SAVED_LAND_FIRST = Object.prototype.hasOwnProperty.call(process.env, 'LAND_FIRST') ? process.env.LAND_FIRST : null;
before(() => { process.env.LAND_FIRST = '0'; });
after(() => {
  if (SAVED_LAND_FIRST === null) delete process.env.LAND_FIRST;
  else process.env.LAND_FIRST = SAVED_LAND_FIRST;
});

afterEach(async () => {
  mergeFirst.verifierReset();
  await killChildren();
});

after(async () => {
  await cleanup();
});

// --- fixtures -------------------------------------------------------------------------------------

// The `[<label>] FAILED (N file(s)):` block the runner writes at the end of a red phase. Its rows are what
// `train-log-parser.js#parseLogFailures` turns into test identities, and therefore what `unitsFromFailure`
// turns into units — the same reader the settle uses.
function failedBlock(files, label = 'test-suite') {
  return [
    `[${label}] FAILED (${files.length} file(s)):`,
    ...files.map((file) => `  - ${file}: stream-red scratch case`),
  ].join('\n');
}

function writePhaseLog(root, name, files, label = 'test-suite') {
  const file = path.join(root, name);
  fs.writeFileSync(file, `${failedBlock(files, label)}\n`);
  return file;
}

// The two lines the gate prints for ONE finished phase (tools/test-gate.sh): the failing mark carrying the
// wall-clock instant, and the progress line naming the phase's own log.
function gateLines(phase, rc, logPath, at = AT) {
  return [
    `[test-gate] failing: phase=${phase} rc=${rc} at=${at}`,
    `[test-gate] progress group=G1 phase=${phase} state=finished rc=${rc} elapsed=122s bytes=430463 log=${logPath} event="red"`,
  ];
}

// The run's own gate log: one `[test-gate] >>> <phase>` header per entry (the header is what decides the
// identity's phase, and therefore the row's project dir) followed by that phase's two lines.
function writeRunLog(root, entries, name = 'verify.log') {
  const file = path.join(root, name);
  const lines = [];
  for (const entry of entries) {
    lines.push(`[test-gate] >>> ${entry.phase}`, ...gateLines(entry.phase, entry.rc, entry.log, entry.at || AT));
  }
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

// A phase's OWN section in the run log: the gate echoes the phase's transcript verbatim between its
// `[test-gate] >>> <phase>` header and its verdict row. The shape is copied from a real run log
// (export-layout's section, closed by
// `[test-gate] FAIL  export-layout (exit 1, <wall>s wall, <cpu> cpu-s, <cores> cores, idle@start <n>, …)`).
function sectionLines(phase, rc, files, { label = 'test-suite', verdict = 'FAIL' } = {}) {
  const lines = [`[test-gate] >>> ${phase}`];
  if (files.length) lines.push(...failedBlock(files, label).split('\n'));
  lines.push(verdict === 'PASS'
    ? `[test-gate] PASS  ${phase} (6s wall, 3.0 cpu-s, 0.50 cores, idle@start 0.0, foreign-test-procs 22)`
    : `[test-gate] FAIL  ${phase} (exit ${rc}, 171s wall, 119.9 cpu-s, 0.70 cores, idle@start 0.1, foreign-test-procs 22)`);
  return lines;
}

// A run log built from SECTIONS ALONE — no `progress … state=finished`, no `failing:` line: exactly the
// sequential-phase shape the progress-line source cannot see.
function writeSectionRunLog(root, sections, name = 'verify.log') {
  const lines = [];
  for (const section of sections) lines.push(...sectionLines(section.phase, section.rc, section.files || [], section));
  const file = path.join(root, name);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

// A unit with the EXACT shape `failure-attribution.js#unitsFromFailure` builds (so `fixRequest.unitKey`
// sees what the settle's own unit sees).
function unitFor(file, phase = PHASE) {
  return {
    kind: 'test',
    identityKey: failureIdentity.identityKey({ kind: 'test', phase, key: file }),
    phase,
    file,
    cases: [],
    paths: [file],
  };
}

function readLedger(root, verifyJobId) {
  return JSON.parse(fs.readFileSync(streamRed.ledgerFile(root, verifyJobId), 'utf8'));
}

async function readRequests(root) {
  return fixRequest.readFixRequests(root);
}

// The switch is read PER CALL, so a case sets it in the body and restores it in a `finally`.
async function withStreamReds(value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, 'LAND_VERIFIER_STREAM_REDS')
    ? process.env.LAND_VERIFIER_STREAM_REDS : null;
  if (value === null) delete process.env.LAND_VERIFIER_STREAM_REDS;
  else process.env.LAND_VERIFIER_STREAM_REDS = value;
  try {
    return await fn();
  } finally {
    if (saved === null) delete process.env.LAND_VERIFIER_STREAM_REDS;
    else process.env.LAND_VERIFIER_STREAM_REDS = saved;
  }
}

// =================================================================================================

describe('C1 — one scan mints the red as a PROVISIONAL request', () => {
  test('a finished rc=1 phase whose log names one file ⇒ ONE open quarantine_fix request, provisional set, lag ≤ 300 s', async () => {
    const root = tmpRoot();
    const phaseLog = writePhaseLog(root, 'test-substrate.log', [U]);
    const logFile = writeRunLog(root, [{ phase: PHASE, rc: 1, log: phaseLog }]);
    const run = { jobId: 'verify-main-abc123', tip: 'abc123def', logFile, startOffset: 0 };
    // The scan runs 30 s after the gate printed the failing mark — the lag the fixer would no longer wait.
    const nowMs = Date.parse(AT) + 30 * 1000;

    const res = await streamRed.scanOnce({ root, run, nowMs });

    assert.strictEqual(res.minted.length, 1, JSON.stringify(res.minted));
    const row = res.minted[0];
    assert.strictEqual(row.created, true, 'the request did not exist before this scan');
    assert.strictEqual(row.phase, PHASE);
    assert.strictEqual(row.failingAt, AT, 'the gate’s own instant is the anchor, never the scan time');
    assert.strictEqual(row.confirmed, false);
    assert.strictEqual(row.closed, false);
    const lag = (Date.parse(row.mintedAt) - Date.parse(row.failingAt)) / 1000;
    assert.ok(lag >= 0 && lag <= 300, `lag ${lag}s must be within 300 s of the failing mark`);

    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    const record = requests[0];
    assert.strictEqual(record.id, row.requestId);
    assert.strictEqual(record.kind, 'quarantine_fix');
    assert.strictEqual(record.reason, 'provisional_stream');
    assert.deepStrictEqual(record.units.map((unit) => unit.file), [U]);
    assert.deepStrictEqual(record.provisional, {
      verifyJobId: run.jobId, phase: PHASE, failingAt: AT, mintedAt: row.mintedAt,
    });
    assert.strictEqual(record.closed, undefined, 'a provisional request is OPEN — that is what the fixer tick spawns from');

    // The ledger is the per-run record, beside the requests it minted, and carries the unit key by which
    // the settle will recognise the unit.
    const ledger = readLedger(root, run.jobId);
    assert.strictEqual(ledger.verifyJobId, run.jobId);
    assert.strictEqual(ledger.tip, run.tip);
    assert.strictEqual(ledger.units.length, 1);
    assert.strictEqual(ledger.units[0].unitKey, fixRequest.unitKey(record.units[0]));
    assert.ok(ledger.offset > 0, 'the offset advanced past the lines it read');
  });

  test('a second scan with no new bytes mints nothing and does not re-write the first unit', async () => {
    const root = tmpRoot();
    const phaseLog = writePhaseLog(root, 'p.log', [U]);
    const logFile = writeRunLog(root, [{ phase: PHASE, rc: 1, log: phaseLog }]);
    const run = { jobId: 'verify-main-quiet', tip: 'tipq', logFile, startOffset: 0 };

    const first = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 1000 });
    assert.strictEqual(first.minted.length, 1);
    const requestFile = fixRequest.fixRequestFile(root, first.minted[0].requestId);
    const before = fs.readFileSync(requestFile, 'utf8');

    const second = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 2000 });
    assert.deepStrictEqual(second.minted, []);
    assert.strictEqual(fs.readFileSync(requestFile, 'utf8'), before, 'the request is untouched');
    assert.strictEqual((await readRequests(root)).length, 1);
  });

  test('tick is single-flight per run, resolves to the scan result, and drains its entry', async () => {
    const root = tmpRoot();
    const phaseLog = writePhaseLog(root, 'p.log', [U]);
    const logFile = writeRunLog(root, [{ phase: PHASE, rc: 1, log: phaseLog }]);
    const run = { jobId: 'verify-main-single', tip: 'tips', logFile, startOffset: 0 };

    const first = streamRed.tick(run, { root });
    const second = streamRed.tick(run, { root });
    assert.strictEqual(first, second, 'the in-flight scan is returned, never started twice');
    const res = await first;
    assert.strictEqual(res.minted.length, 1);
    assert.strictEqual(streamRed.inFlight.size, 0, 'the single-flight entry drains when the scan settles');
  });
});

describe('the log grows between ticks', () => {
  test('the second scan picks up ONLY the new phase; the first unit is not re-written', async () => {
    const root = tmpRoot();
    const firstLog = writePhaseLog(root, 'p1.log', [U]);
    const logFile = writeRunLog(root, [{ phase: PHASE, rc: 1, log: firstLog }]);
    const run = { jobId: 'verify-main-grow', tip: 'tipg', logFile, startOffset: 0 };

    const first = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 1000 });
    assert.strictEqual(first.minted.length, 1);
    const firstRequestFile = fixRequest.fixRequestFile(root, first.minted[0].requestId);
    const firstBytes = fs.readFileSync(firstRequestFile, 'utf8');

    // The run moves on: a second phase finishes red, with its own log and its own file.
    const secondLog = writePhaseLog(root, 'p2.log', [V]);
    fs.appendFileSync(logFile, `[test-gate] >>> ${PHASE}\n${gateLines(PHASE, 1, secondLog, '2026-11-30T03:31:12Z').join('\n')}\n`);

    const second = await streamRed.scanOnce({ root, run, nowMs: Date.parse('2026-11-30T03:31:20Z') });
    assert.strictEqual(second.minted.length, 1, 'exactly the new phase');
    assert.notStrictEqual(second.minted[0].requestId, first.minted[0].requestId);
    assert.strictEqual(fs.readFileSync(firstRequestFile, 'utf8'), firstBytes, 'the first request is not re-written');

    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 2);
    const files = requests.map((record) => record.units[0].file).sort();
    assert.deepStrictEqual(files, [U, V].sort());
    assert.strictEqual(readLedger(root, run.jobId).units.length, 2);
  });

  test('a log larger than one read chunk is still scanned whole', async () => {
    const root = tmpRoot();
    const phaseLog = writePhaseLog(root, 'p.log', [U]);
    const logFile = writeRunLog(root, [{ phase: PHASE, rc: 1, log: phaseLog }]);
    // Push the interesting lines past a 1 MiB chunk boundary (the reader reads the tail in chunks).
    fs.appendFileSync(logFile, `${'x'.repeat(255)}\n`.repeat(9000)); // ~2.3 MiB of ignored lines
    // A SECOND phase name, so the reader's last-writer-wins per phase cannot mask the first one.
    fs.appendFileSync(logFile, `[test-gate] >>> ctm-unit\n${gateLines('ctm-unit', 1, writePhaseLog(root, 'p2.log', [V])).join('\n')}\n`);
    const run = { jobId: 'verify-main-big', tip: 'tipb', logFile, startOffset: 0 };

    const res = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 1000 });

    assert.strictEqual(res.minted.length, 2, JSON.stringify(res.minted));
    assert.deepStrictEqual(res.minted.map((row) => row.phase), [PHASE, 'ctm-unit']);
    assert.deepStrictEqual(
      res.minted.map((row) => row.unitKey).sort(),
      [fixRequest.unitKey(unitFor(U, PHASE)), fixRequest.unitKey(unitFor(V, 'ctm-unit'))].sort(),
    );
    assert.strictEqual(readLedger(root, run.jobId).offset, fs.statSync(logFile).size, 'the whole complete log is consumed');
  });

  test('a partially written line is left for the next scan (whole lines only)', async () => {
    const root = tmpRoot();
    const phaseLog = writePhaseLog(root, 'p.log', [U]);
    const logFile = writeRunLog(root, [{ phase: PHASE, rc: 1, log: phaseLog }]);
    const run = { jobId: 'verify-main-partial', tip: 'tipp', logFile, startOffset: 0 };
    // A truncation mid-line: the gate had written the failing mark but not yet its newline.
    const header = `[test-gate] >>> ${PHASE}\n`;
    fs.writeFileSync(logFile, `${header}[test-gate] failing: phase=${PHASE} rc=1 at=${AT}`);

    const res = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 1000 });
    assert.deepStrictEqual(res.minted, [], 'an unterminated line is not parsed');
    const ledger = readLedger(root, run.jobId);
    assert.strictEqual(ledger.offset, Buffer.byteLength(header), 'the offset stops at the last complete line');
  });
});

describe('rc=0 / rc=3 / a phase that named no failing file mint nothing', () => {
  test('a green phase, a degraded phase and a flaky-only phase all mint nothing', async () => {
    const root = tmpRoot();
    const okLog = writePhaseLog(root, 'ok.log', [U]);
    const degradedLog = writePhaseLog(root, 'degraded.log', [U]);
    // A phase whose isolated rerun PASSED: the runner prints only the FLAKY note, no FAILED block.
    const flakyLog = path.join(root, 'flaky.log');
    fs.writeFileSync(flakyLog, '[run-hermetic] FLAKY (passed on isolated rerun): stream-red-flaky.test.js\n');
    // Three DIFFERENT phase names, so no phase's later line overwrites an earlier one in the reader map.
    const logFile = writeRunLog(root, [
      { phase: 'ctm-unit', rc: 0, log: okLog },
      { phase: 'ctm-changed', rc: 3, log: degradedLog },
      { phase: 'ctm-full', rc: 1, log: flakyLog },
    ]);
    const run = { jobId: 'verify-main-nored', tip: 'tipn', logFile, startOffset: 0 };

    const res = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 1000 });

    assert.deepStrictEqual(res.minted, []);
    assert.deepStrictEqual(await readRequests(root), [], 'no request may be written for any of them');
  });

  test('a phase whose per-phase log is unreadable is skipped silently', async () => {
    const root = tmpRoot();
    const logFile = writeRunLog(root, [{ phase: PHASE, rc: 1, log: path.join(root, 'gone.log') }]);
    const run = { jobId: 'verify-main-gone', tip: 'tipx', logFile, startOffset: 0 };

    const res = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 1000 });

    assert.deepStrictEqual(res.minted, []);
    assert.deepStrictEqual(await readRequests(root), []);
  });

  test('a missing run log is a no-op and writes NO ledger', async () => {
    const root = tmpRoot();
    const run = { jobId: 'verify-main-nolog', tip: 'tip', logFile: path.join(root, 'never-written.log'), startOffset: 0 };
    const res = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) });
    assert.deepStrictEqual(res.minted, []);
    assert.strictEqual(fs.existsSync(streamRed.ledgerDir(root)), false, 'nothing has been seen, so nothing is recorded');
  });
});

describe('the switch', () => {
  test('LAND_VERIFIER_STREAM_REDS=0 makes every export a no-op', async () => {
    await withStreamReds('0', async () => {
      const root = tmpRoot();
      const phaseLog = writePhaseLog(root, 'p.log', [U]);
      const logFile = writeRunLog(root, [{ phase: PHASE, rc: 1, log: phaseLog }]);
      const run = { jobId: 'verify-main-off', tip: 'tipo', logFile, startOffset: 0 };

      const res = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 1000 });
      assert.deepStrictEqual(res.minted, []);
      assert.strictEqual(fs.existsSync(streamRed.ledgerDir(root)), false, 'no ledger is written with the switch off');
      assert.deepStrictEqual(await readRequests(root), []);

      // …and the settle-side readers behave as if no streaming had ever happened.
      assert.deepStrictEqual(streamRed.partition({ root, verifyJobId: run.jobId, units: [unitFor(U)] }), { covered: [], rest: [unitFor(U)] });
      assert.strictEqual(
        streamRed.quarantineRequestId({ root, verifyJobId: run.jobId, units: [unitFor(U)], verifierTip: 'tip' }),
        fixRequest.requestId('quarantine_fix', [unitFor(U)], { verifierTip: 'tip' }),
      );
    });
  });

  test('with the switch ON the same scan mints the red', async () => {
    await withStreamReds('1', async () => {
      const root = tmpRoot();
      const phaseLog = writePhaseLog(root, 'p.log', [U]);
      const logFile = writeRunLog(root, [{ phase: PHASE, rc: 1, log: phaseLog }]);
      const res = await streamRed.scanOnce({
        root, run: { jobId: 'verify-main-on', tip: 'tipon', logFile, startOffset: 0 }, nowMs: Date.parse(AT) + 1000,
      });
      assert.strictEqual(res.minted.length, 1);
    });
  });
});

describe('C3 — the settle ABSORBS what the verifier streamed', () => {
  async function streamU(root) {
    const phaseLog = writePhaseLog(root, 'u.log', [U]);
    const logFile = writeRunLog(root, [{ phase: PHASE, rc: 1, log: phaseLog }]);
    const res = await streamRed.scanOnce({
      root, run: { jobId: 'verify-main-c3', tip: 'tipc3', logFile, startOffset: 0 }, nowMs: Date.parse(AT) + 30 * 1000,
    });
    assert.strictEqual(res.minted.length, 1);
    return res.minted[0];
  }

  test('with no ledger, quarantineRequestId is EXACTLY today’s fixRequest.requestId', async () => {
    const root = tmpRoot();
    const units = [unitFor(U), unitFor(V)];
    assert.strictEqual(
      streamRed.quarantineRequestId({ root, verifyJobId: 'verify-main-none', units, verifierTip: 'tip' }),
      fixRequest.requestId('quarantine_fix', units, { verifierTip: 'tip' }),
    );
    assert.deepStrictEqual(streamRed.partition({ root, verifyJobId: 'verify-main-none', units }), { covered: [], rest: units });
  });

  test('partition names the streamed unit, and the id is the request for the UNcovered remainder', async () => {
    const root = tmpRoot();
    const row = await streamU(root);
    const units = [unitFor(U), unitFor(V)];

    const { covered, rest } = streamRed.partition({ root, verifyJobId: 'verify-main-c3', units });
    assert.strictEqual(covered.length, 1);
    assert.strictEqual(covered[0].requestId, row.requestId);
    assert.strictEqual(covered[0].unit.file, U);
    assert.deepStrictEqual(rest.map((unit) => unit.file), [V]);

    // The id the settle will use for [U, V] is the request for [V] ONLY — U already has its own.
    assert.strictEqual(
      streamRed.quarantineRequestId({ root, verifyJobId: 'verify-main-c3', units, verifierTip: 'tipc3' }),
      fixRequest.requestId('quarantine_fix', [unitFor(V)], { verifierTip: 'tipc3' }),
    );
    // …and the settle-side write for that remainder reuses that very id.
    const written = fixRequest.writeFixRequest(root, {
      kind: 'quarantine_fix', units: rest, evidence: { real: true }, verifierTip: 'tipc3', quarantineJobId: 'job-q', members: ['job-0'],
    });
    assert.notStrictEqual(written.id, row.requestId, 'U keeps its own request; only the remainder is written');

    // promote fills in what the provisional write could not know, and says the red was confirmed.
    streamRed.promote({ root, verifyJobId: 'verify-main-c3', requestId: row.requestId, quarantineJobId: 'job-q', members: ['job-0'], evidence: { real: true } });
    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 2, JSON.stringify(requests));
    const streamed = requests.find((record) => record.id === row.requestId);
    assert.strictEqual(streamed.id, row.requestId, 'U’s request id is UNCHANGED');
    assert.strictEqual(streamed.quarantineJobId, 'job-q');
    assert.deepStrictEqual(streamed.members, ['job-0']);
    assert.strictEqual(streamed.provisional.confirmed, true);
    assert.strictEqual(streamed.provisional.verifyJobId, 'verify-main-c3');
    assert.strictEqual(readLedger(root, 'verify-main-c3').units[0].confirmed, true);

    // Idempotent: a second absorption pass (the arm run twice) creates nothing new and changes no id.
    const before = (await readRequests(root)).map((record) => record.id).sort();
    const again = streamRed.partition({ root, verifyJobId: 'verify-main-c3', units });
    assert.deepStrictEqual(again.covered.map((entry) => entry.requestId), [row.requestId]);
    for (const entry of again.covered) {
      streamRed.promote({ root, verifyJobId: 'verify-main-c3', requestId: entry.requestId, quarantineJobId: 'job-q', members: ['job-0'], evidence: { real: true } });
    }
    assert.deepStrictEqual((await readRequests(root)).map((record) => record.id).sort(), before);
  });

  test('promote never overwrites a quarantineJobId a record already carries', async () => {
    const root = tmpRoot();
    const row = await streamU(root);
    streamRed.promote({ root, verifyJobId: 'verify-main-c3', requestId: row.requestId, quarantineJobId: 'job-first', members: [], evidence: null });
    streamRed.promote({ root, verifyJobId: 'verify-main-c3', requestId: row.requestId, quarantineJobId: 'job-second', members: [], evidence: null });
    const record = (await readRequests(root)).find((entry) => entry.id === row.requestId);
    assert.strictEqual(record.quarantineJobId, 'job-first');
  });

  test('C3 claim: a live fixer CLAIMING U stops planFixer from planning U again', async () => {
    const root = tmpRoot();
    const row = await streamU(root);
    const vUnit = unitFor(V);
    fixRequest.writeFixRequest(root, {
      kind: 'quarantine_fix', units: [vUnit], evidence: null, verifierTip: 'tipc3', quarantineJobId: 'job-q', members: [],
    });
    streamRed.promote({ root, verifyJobId: 'verify-main-c3', requestId: row.requestId, quarantineJobId: 'job-q', members: [], evidence: null });

    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 2, JSON.stringify(requests));

    // No claim: both open requests are one cluster and would spawn together.
    const unclaimed = planFixer(requests, { nowMs: Date.parse(AT) + 60 * 1000 });
    assert.ok(unclaimed.spawn, 'with no claim the pass dispatches the cluster');
    assert.deepStrictEqual([...unclaimed.spawn.cluster].sort(), requests.map((record) => record.id).sort());

    // U's id claimed by a live fixer: the cluster OVERLAPS the claim, so this pass spawns nothing —
    // U is never handed to a second fixer.
    const claimed = planFixer(requests, { nowMs: Date.parse(AT) + 60 * 1000, claimedIds: [row.requestId] });
    assert.strictEqual(claimed.spawn, null, 'the cluster overlaps a live claim ⇒ nothing spawns');
    assert.strictEqual(claimed.defer, null, 'and nothing is deferred either — the next pass re-plans');
  });
});

describe('finishRun', () => {
  test('closes only the rows THIS run created and nothing confirmed', async () => {
    const root = tmpRoot();
    // W already has a request (written before this verify): its mint is `created:false` and must survive.
    const wWritten = fixRequest.writeFixRequest(root, {
      kind: 'quarantine_fix', units: [unitFor(W)], evidence: null, verifierTip: 'tipf', reason: 'pre_existing',
    });
    const phaseLog = writePhaseLog(root, 'p.log', [U, V, W]);
    const logFile = writeRunLog(root, [{ phase: PHASE, rc: 1, log: phaseLog }]);
    const run = { jobId: 'verify-main-finish', tip: 'tipf', logFile, startOffset: 0 };

    const res = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 1000 });
    assert.strictEqual(res.minted.length, 3, JSON.stringify(res.minted));
    const uRow = res.minted.find((row) => row.requestId !== wWritten.id && row.created === true);
    const vRow = res.minted.find((row) => row.requestId !== uRow.requestId && row.requestId !== wWritten.id);
    const wRow = res.minted.find((row) => row.requestId === wWritten.id);
    assert.strictEqual(wRow.created, false, 'W existed before this run');

    // V's red IS confirmed by the settle; U's is not.
    streamRed.promote({ root, verifyJobId: run.jobId, requestId: vRow.requestId, quarantineJobId: 'job-q', members: [], evidence: null });

    const out = await streamRed.finishRun({ root, verifyJobId: run.jobId });
    assert.deepStrictEqual(out.closed, [uRow.requestId], 'exactly the unconfirmed, created-here row');

    const requests = await readRequests(root);
    const u = requests.find((record) => record.id === uRow.requestId);
    const v = requests.find((record) => record.id === vRow.requestId);
    const w = requests.find((record) => record.id === wWritten.id);
    assert.strictEqual(u.closed.reason, 'provisional_unconfirmed');
    assert.strictEqual(v.closed, undefined, 'a confirmed row stays open (the fixer is on it)');
    assert.strictEqual(w.closed, undefined, 'a request that predates this run is never closed by it');

    const ledger = readLedger(root, run.jobId);
    assert.strictEqual(ledger.units.find((row) => row.requestId === uRow.requestId).closed, true);
    assert.strictEqual(ledger.units.find((row) => row.requestId === vRow.requestId).closed, false);
    assert.strictEqual(ledger.units.find((row) => row.requestId === wWritten.id).closed, false);

    // Idempotent: a second finishRun closes nothing new.
    assert.deepStrictEqual(await streamRed.finishRun({ root, verifyJobId: run.jobId }), { closed: [] });
  });
});

describe('the verifier tick streams while a run is IN FLIGHT', () => {
  function ctxFor(world) {
    return { cwd: world.repo, root: landingDir(world), common: path.join(world.repo, '.git') };
  }

  test('a live run makes verifierTick call deps.streamRed.tick with the run’s logFile — not awaited', async () => {
    const world = mkWorld();
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    advanceTarget(world, 'moved.txt', 'moved\n', 'main: moved');
    const ctx = ctxFor(world);

    const tickCalls = [];
    let release;
    const gateStarted = new Promise((resolve) => { release = resolve; });
    let gateEntered;
    const entered = new Promise((resolve) => { gateEntered = resolve; });
    const saved = gate.runGate;
    gate.runGate = async (gateCtx) => {
      fs.writeFileSync(gateCtx.logFile, `[test-gate] >>> ${PHASE}\n${gateLines(PHASE, 1, 'ignored.log').join('\n')}\n`);
      gateEntered();
      await gateStarted;
      return { verdict: 'PASS', reason: null, seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null };
    };

    try {
      mergeFirst.verifierReset();
      const due = mergeFirst.verifierNeeded(ctx);
      assert.ok(due, 'the verifier is due on the world’s newer tip');
      const streamRedStub = { tick: (run, opts) => { tickCalls.push({ run, opts }); return Promise.resolve({ minted: [] }); } };
      mergeFirst.verifierTick(ctx, null, { streamRed: streamRedStub, afterValidated: async () => {} });
      await entered; // the run is now inside its gate — `verifier.run` is set
      // ONE more beat while the run is in flight: that beat is the streaming seam.
      mergeFirst.verifierTick(ctx, null, { streamRed: streamRedStub, afterValidated: async () => {} });
      await waitFor(() => tickCalls.length > 0, { label: 'the in-flight beat streams the run' });

      assert.strictEqual(tickCalls.length, 1, JSON.stringify(tickCalls));
      assert.strictEqual(tickCalls[0].run.jobId, mergeFirst.verifierJobId(due.target, due.tip));
      assert.ok(tickCalls[0].run.logFile, 'the descriptor carries the run’s own log file');
      assert.ok(fs.existsSync(tickCalls[0].run.logFile));
      assert.strictEqual(tickCalls[0].opts.root, ctx.root);
      // The tick was NOT awaited: the run is still inside the gate while the scan was asked for.
      release();
      await mergeFirst.verifierSettled();
    } finally {
      release();
      gate.runGate = saved;
    }
  });
});

describe('the settle-side absorption, end to end', () => {
  test('a streamed unit is promoted by settle and never becomes a second request', async () => {
    const files = [U, V];
    const world = mkWorld();
    const tips = [
      commitFile(world.repo, files[0], 'a\n', 'member 0'),
      commitFile(world.repo, files[1], 'b\n', 'member 1'),
    ];
    const root = landingDir(world);
    fs.mkdirSync(root, { recursive: true }); // the landing root, as the queue creates it on first use
    const jobId = 'verify-main-streamsettle';
    // The verifier streamed U while the run was still live…
    const phaseLog = writePhaseLog(root, 'u.log', [U]);
    const logFile = writeRunLog(root, [{ phase: PHASE, rc: 1, log: phaseLog }]);
    const streamed = await streamRed.scanOnce({
      root, run: { jobId, tip: tips[1], logFile, startOffset: 0 }, nowMs: Date.parse(AT) + 30 * 1000,
    });
    assert.strictEqual(streamed.minted.length, 1);
    const streamedId = streamed.minted[0].requestId;

    // …and the run then FAILED: the settle sees BOTH files.
    const result = await neverBlockSettle.settle({
      ctx: { root, cwd: world.repo },
      due: { target: 'main', tip: tips[1], base: world.base, config: { regenerate: [] } },
      logText: [
        `[test-gate] >>> ${PHASE}`,
        `[test-suite] FAILED (${files.length} file(s)):`,
        ...files.map((file) => `  - ${file}: stream-red absorption case`),
      ].join('\n'),
      base: world.base,
      members: tips.map((tip, index) => ({ id: `job-${index}`, jobId: `job-${index}`, tip, job: { id: `job-${index}` } })),
      diagnosis: { identities: [], triaged: { skipped: null } },
      jobId,
      row: (entry) => entry,
      deps: {
        quarantine: async () => ({ jobId: 'job-quarantine' }),
        recordVerdict: () => null,
        findCulprit: async () => { throw new Error('a quarantine runs no advisory scan'); },
        reproducesAt: async () => { throw new Error('a quarantine runs no advisory scan'); },
      },
    });

    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    assert.strictEqual(result.job, 'job-quarantine');

    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 2, JSON.stringify(requests.map((record) => record.id)));
    const streamedRecord = requests.find((record) => record.id === streamedId);
    assert.ok(streamedRecord, 'the streamed request survived — no second request for U');
    assert.strictEqual(streamedRecord.quarantineJobId, 'job-quarantine', 'promoted with the settle’s job');
    assert.strictEqual(streamedRecord.provisional.confirmed, true);
    assert.deepStrictEqual(streamedRecord.units.map((unit) => unit.file), [U]);
    const written = requests.find((record) => record.id !== streamedId);
    assert.deepStrictEqual(written.units.map((unit) => unit.file), [V], 'the arm writes ONLY the remainder');
    assert.strictEqual(written.quarantineJobId, 'job-quarantine');
  });
});

describe('the SECTION source — a phase with no progress line is still covered', () => {
  test('a sequential phase that printed only its own section mints its test unit', async () => {
    const root = tmpRoot();
    // export-layout: `>>>` header, its transcript, `FAIL  export-layout (exit 1, …)` — and NOTHING else.
    // No `progress … state=finished` (its log path would be unreadable anyway) and no `failing:` line.
    const logFile = writeSectionRunLog(root, [{ phase: 'export-layout', rc: 1, files: [U] }]);
    const run = { jobId: 'verify-main-sec1', tip: 'tipse1', logFile, startOffset: 0 };
    const nowMs = Date.parse(AT) + 30 * 1000;

    const res = await streamRed.scanOnce({ root, run, nowMs });

    assert.strictEqual(res.minted.length, 1, JSON.stringify(res.minted));
    const row = res.minted[0];
    assert.strictEqual(row.phase, 'export-layout');
    assert.strictEqual(row.unitKey, fixRequest.unitKey(unitFor(U, 'export-layout')));
    assert.strictEqual(row.created, true);
    // No `failing:` line was printed for this phase, so the anchor is the scan's own clock — one tick late.
    assert.strictEqual(row.failingAt, new Date(nowMs).toISOString());

    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    assert.deepStrictEqual(requests[0].units.map((unit) => unit.file), [U]);
    assert.strictEqual(requests[0].reason, 'provisional_stream');

    const ledger = readLedger(root, run.jobId);
    assert.strictEqual(ledger.openSection, null, 'the verdict row closed the section');
    assert.strictEqual(ledger.units.length, 1);
  });

  test('a section split across two scans mints once, in the scan that saw its verdict row', async () => {
    const root = tmpRoot();
    const logFile = path.join(root, 'verify.log');
    const [header, ...rest] = sectionLines('ctm-changed', 1, [V]);
    fs.writeFileSync(logFile, `${header}\n`);
    const run = { jobId: 'verify-main-split', tip: 'tipsplit', logFile, startOffset: 0 };

    const first = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 1000 });
    assert.deepStrictEqual(first.minted, [], 'a section with no verdict row yet mints nothing');
    const open = readLedger(root, run.jobId).openSection;
    assert.ok(open, 'the open section is held on the ledger');
    assert.strictEqual(open.phase, 'ctm-changed');
    assert.strictEqual(open.startOffset, 0, 'held by its `>>>` line byte offset');
    assert.deepStrictEqual(Object.keys(open).sort(), ['phase', 'startOffset'], 'never by its text');

    fs.appendFileSync(logFile, `${rest.join('\n')}\n`);
    const second = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 2000 });
    assert.strictEqual(second.minted.length, 1, JSON.stringify(second.minted));
    assert.strictEqual(second.minted[0].unitKey, fixRequest.unitKey(unitFor(V, 'ctm-changed')));
    assert.strictEqual(readLedger(root, run.jobId).openSection, null);

    // A third scan has nothing left: the section was consumed exactly once.
    assert.deepStrictEqual((await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 3000 })).minted, []);
    assert.strictEqual((await readRequests(root)).length, 1);
  });

  test('a PASS section, an exit-3 FAIL and a summary-only FAIL line all mint nothing', async () => {
    const root = tmpRoot();
    const logFile = writeSectionRunLog(root, [
      { phase: 'privacy', rc: 0, files: [U], verdict: 'PASS' },
      { phase: 'ctm-relay-selected', rc: 3, files: [V] },
    ]);
    // The run's tail SUMMARY repeats the verdict rows with no `>>>` header in front of them.
    fs.appendFileSync(logFile, [
      '[test-gate] FAIL  export-layout (exit 1, 171s wall, 119.9 cpu-s)',
      '[test-gate] FAIL  ctm-changed (exit 1, 2551s wall, 6058.5 cpu-s)',
    ].join('\n') + '\n');
    const run = { jobId: 'verify-main-none', tip: 'tipnone', logFile, startOffset: 0 };

    const res = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 1000 });

    assert.deepStrictEqual(res.minted, []);
    assert.deepStrictEqual(await readRequests(root), []);
    const ledger = readLedger(root, run.jobId);
    assert.strictEqual(ledger.openSection, null, 'nothing is left open');
    assert.strictEqual(ledger.units.length, 0);
  });

  test('six failing phases, mixed sources — every test unit is minted exactly once', async () => {
    const root = tmpRoot();
    // The multi-phase shape: three phases printed a progress line (and one of them a `failing:` line too), three
    // printed ONLY their section. `failingAt` for the parallel ones comes from the gate's own instant.
    const specs = [
      { phase: 'export-layout', rc: 1, file: U, progress: false, failing: false },
      { phase: 'parity-ev1-core-alone', rc: 2, file: V, progress: true, failing: true },
      { phase: 'test-substrate', rc: 1, file: W, progress: true, failing: false },
      { phase: 'ctm-changed', rc: 1, file: U2, progress: false, failing: false },
      { phase: 'root-selected', rc: 1, file: V2, progress: false, failing: false },
      { phase: 'installer-selected', rc: 1, file: W2, progress: true, failing: false },
    ];
    const lines = [];
    for (const spec of specs) {
      if (!spec.progress) continue;
      const phaseLog = writePhaseLog(root, `${spec.phase}.log`, [spec.file]);
      if (spec.failing) lines.push(`[test-gate] failing: phase=${spec.phase} rc=${spec.rc} at=${AT}`);
      lines.push(`[test-gate] progress group=G0 phase=${spec.phase} state=finished rc=${spec.rc} elapsed=122s bytes=430463 log=${phaseLog} event="red"`);
    }
    for (const spec of specs) lines.push(...sectionLines(spec.phase, spec.rc, [spec.file]));
    const logFile = path.join(root, 'verify.log');
    fs.writeFileSync(logFile, `${lines.join('\n')}\n`);
    const run = { jobId: 'verify-main-ab12', tip: 'tipab12', logFile, startOffset: 0 };

    const res = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 30 * 1000 });

    const expected = specs.map((spec) => fixRequest.unitKey(unitFor(spec.file, spec.phase))).sort();
    const keys = res.minted.map((row) => row.unitKey).sort();
    assert.deepStrictEqual(keys, expected, JSON.stringify(res.minted));
    assert.strictEqual(new Set(keys).size, keys.length, 'no unit is minted twice');
    assert.deepStrictEqual(res.minted.map((row) => row.phase).sort(), specs.map((spec) => spec.phase).sort());
    assert.strictEqual((await readRequests(root)).length, 6, 'one request per failing unit');

    // The phases that printed `failing:` anchor to the gate's instant; the rest to the scan clock.
    assert.strictEqual(res.minted.find((row) => row.phase === 'parity-ev1-core-alone').failingAt, AT);
    assert.strictEqual(
      res.minted.find((row) => row.phase === 'ctm-changed').failingAt,
      new Date(Date.parse(AT) + 30 * 1000).toISOString(),
    );
  });

  test('both sources over the same unit write exactly ONE request', async () => {
    const root = tmpRoot();
    const phaseLog = writePhaseLog(root, 'both.log', [U]);
    const logFile = path.join(root, 'verify.log');
    // The same red named twice: the progress line (which reads the phase's own log) AND the phase's
    // section. `installer-selected` in the real run is this shape (progress line 569389, section 632829).
    fs.writeFileSync(logFile, [
      `[test-gate] >>> ${PHASE}`,
      `[test-gate] failing: phase=${PHASE} rc=1 at=${AT}`,
      `[test-gate] progress group=G0 phase=${PHASE} state=finished rc=1 elapsed=122s bytes=430463 log=${phaseLog} event="red"`,
      ...failedBlock([U], 'test-suite').split('\n'),
      `[test-gate] FAIL  ${PHASE} (exit 1, 171s wall, 119.9 cpu-s, 0.70 cores, idle@start 0.1, foreign-test-procs 22)`,
    ].join('\n') + '\n');
    const run = { jobId: 'verify-main-both', tip: 'tipboth', logFile, startOffset: 0 };

    const res = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 1000 });

    assert.strictEqual(res.minted.length, 1, JSON.stringify(res.minted));
    assert.strictEqual(res.minted[0].unitKey, fixRequest.unitKey(unitFor(U, PHASE)));
    assert.strictEqual(readLedger(root, run.jobId).units.length, 1);
    assert.strictEqual((await readRequests(root)).length, 1, 'the settled unit is never written twice');
  });

  test('promote keeps a PRE-EXISTING record’s members and evidence; a streamed one takes the settle’s', async () => {
    const root = tmpRoot();
    // A request written by the ordinary settle BEFORE this verify streamed anything: no `provisional`.
    const pre = fixRequest.writeFixRequest(root, {
      kind: 'quarantine_fix',
      units: [unitFor(U)],
      evidence: { orig: true },
      verifierTip: 'tippre',
      quarantineJobId: 'job-orig',
      members: ['member-orig'],
      reason: 'pre_existing',
    });
    assert.strictEqual(pre.created, true);

    const out = streamRed.promote({
      root, verifyJobId: 'verify-main-pre', requestId: pre.id,
      quarantineJobId: 'job-new', members: ['member-new'], evidence: { new: true },
    });
    assert.strictEqual(out.ok, true);

    const record = (await readRequests(root)).find((entry) => entry.id === pre.id);
    assert.deepStrictEqual(record.members, ['member-orig'], 'a pre-existing record keeps its members');
    assert.deepStrictEqual(record.evidence, { orig: true }, '…and its evidence');
    assert.strictEqual(record.quarantineJobId, 'job-orig', '…and its quarantineJobId');
    assert.strictEqual(record.provisional.confirmed, true, 'but the red is marked confirmed');
  });
});

describe('the SECTION source and the end settle agree on every unit key', () => {
  test('neverBlockSettle.settle over the whole fixture log builds exactly the section-minted keys', async () => {
    const files = [U, V, W];
    const world = mkWorld();
    const tips = [
      commitFile(world.repo, files[0], 'a\n', 'member 0'),
      commitFile(world.repo, files[1], 'b\n', 'member 1'),
      commitFile(world.repo, files[2], 'c\n', 'member 2'),
    ];
    const root = landingDir(world);
    fs.mkdirSync(root, { recursive: true });
    const jobId = 'verify-main-sections';
    // Three phases, the multi-phase shape: two name test files in their sections, one (`parity-ev1-core-alone`,
    // a routing.json failure) names none — and the tail repeats the verdict rows with no `>>>` header.
    const logFile = writeSectionRunLog(root, [
      { phase: 'test-substrate', rc: 1, files: [U, V] },
      { phase: 'ctm-changed', rc: 1, files: [W] },
      { phase: 'parity-ev1-core-alone', rc: 2, files: [] },
    ]);
    fs.appendFileSync(logFile, [
      '[test-gate] FAIL  test-substrate (exit 1, 178s wall, 190.8 cpu-s)',
      '[test-gate] FAIL  ctm-changed (exit 1, 2551s wall, 6058.5 cpu-s)',
      '[test-gate] FAIL  parity-ev1-core-alone (exit 2, 1s wall, 0.1 cpu-s)',
    ].join('\n') + '\n');
    const logText = fs.readFileSync(logFile, 'utf8');

    const streamed = await streamRed.scanOnce({
      root, run: { jobId, tip: tips[2], logFile, startOffset: 0 }, nowMs: Date.parse(AT) + 30 * 1000,
    });
    assert.strictEqual(streamed.minted.length, 3, JSON.stringify(streamed.minted));

    const result = await neverBlockSettle.settle({
      ctx: { root, cwd: world.repo },
      due: { target: 'main', tip: tips[2], base: world.base, config: { regenerate: [] } },
      logText,
      base: world.base,
      members: tips.map((tip, index) => ({ id: `job-${index}`, jobId: `job-${index}`, tip, job: { id: `job-${index}` } })),
      diagnosis: { identities: [], triaged: { skipped: null } },
      jobId,
      row: (entry) => entry,
      deps: {
        quarantine: async () => ({ jobId: 'job-quarantine' }),
        recordVerdict: () => null,
        findCulprit: async () => { throw new Error('a quarantine runs no advisory scan'); },
        reproducesAt: async () => { throw new Error('a quarantine runs no advisory scan'); },
      },
    });
    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));

    const settleKeys = new Set((await readRequests(root))
      .flatMap((record) => record.units)
      .filter((unit) => unit.kind === 'test')
      .map((unit) => fixRequest.unitKey(unit)));
    assert.deepStrictEqual(
      [...settleKeys].sort(),
      streamed.minted.map((row) => row.unitKey).sort(),
      'the stream mints exactly the units the end settle builds — never a key only one side knows',
    );
    assert.strictEqual(settleKeys.size, 3);
  });
});

// =================================================================================================
// The EARLIEST signal: a progress line whose `event` already carries the runner's post-rerun
// TERMINAL `FAILED (N file(s)):` block. In a real run:
// its `planned` group wrote the section into the run log only when the GROUP ended, so the run finished
// (gate end → base rerun → settle) with the `planned` group's `>>> root-selected` never scanned — and the
// phase itself never printed `[test-gate] failing:` nor `state=finished`. The only earlier signal was the
// observer heartbeats, whose `event` field mirrors the runner's own last line.
// =================================================================================================

describe('a progress line whose EVENT says the runner already FAILED', () => {
  // `root-selected` runs its launcher at the REPOSITORY ROOT (`PHASE_LAUNCHER_DIRS` gives it a null dir),
  // so its rows are already repo-relative: these file strings are the identity keys unchanged.
  const ROOT_PHASE = 'root-selected';
  const SHADOW = 'tests/shadow-neutralize.test.js';
  const PLAN = 'tests/test-plan-ownership.test.js';
  const FILES = [SHADOW, PLAN];

  // The observer heartbeats: `state=running` (NOT finished), no rc, the runner's terminal block mirrored
  // into `event`. Two of them, so the dedupe guard is exercised.
  function progressFailedLines(phaseLog, label = 'run-hermetic') {
    return [
      `[test-gate] progress group=planned phase=${ROOT_PHASE} state=running elapsed=1078s bytes=2657910 log=${phaseLog} event="[${label}] FAILED (2 file(s)):"`,
      `[test-gate] progress group=planned phase=${ROOT_PHASE} state=running elapsed=1080s bytes=2657910 log=${phaseLog} event="[${label}] FAILED (2 file(s)):"`,
    ];
  }
  function writeProgressOnlyLog(root, phaseLog, name = 'progress.log', label = 'run-hermetic') {
    const file = path.join(root, name);
    fs.writeFileSync(file, `${progressFailedLines(phaseLog, label).join('\n')}\n`);
    return file;
  }
  const expectedKeys = () => FILES.map((file) => fixRequest.unitKey(unitFor(file, ROOT_PHASE))).sort();

  test('(1) the progress source ALONE mints both units — before the section is in the run log', async () => {
    const root = tmpRoot();
    const phaseLog = writePhaseLog(root, `${ROOT_PHASE}.log`, FILES, 'run-hermetic');
    const logFile = writeProgressOnlyLog(root, phaseLog);
    const run = { jobId: 'verify-main-cd34-prog', tip: 'tipcd34', logFile, startOffset: 0 };
    const nowMs = Date.parse(AT) + 95 * 60 * 1000;

    const res = await streamRed.scanOnce({ root, run, nowMs });

    assert.deepStrictEqual(res.minted.map((row) => row.unitKey).sort(), expectedKeys(), JSON.stringify(res.minted));
    assert.strictEqual(res.minted.length, 2, 'one row per file');
    assert.deepStrictEqual(res.minted.map((row) => row.phase), [ROOT_PHASE, ROOT_PHASE]);
    // No `failing:` line and no rc, so the anchor is the scan's own clock and `phaseText` was built with rc 1.
    assert.strictEqual(res.minted[0].failingAt, new Date(nowMs).toISOString());

    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 2, JSON.stringify(requests.map((record) => record.id)));
    assert.deepStrictEqual(requests.map((record) => record.units[0].file).sort(), FILES.slice().sort());
    assert.ok(requests.every((record) => record.reason === 'provisional_stream'));
    assert.ok(requests.every((record) => record.provisional && record.provisional.phase === ROOT_PHASE));
    // The phase log was read ONCE, so the repeated heartbeat never re-reads it.
    assert.deepStrictEqual(readLedger(root, run.jobId).progressFailedSeen, { [ROOT_PHASE]: true });
  });

  test('(1b) a later scan of the SAME repeated heartbeats mints nothing new', async () => {
    const root = tmpRoot();
    const phaseLog = writePhaseLog(root, `${ROOT_PHASE}.log`, FILES, 'run-hermetic');
    const logFile = writeProgressOnlyLog(root, phaseLog);
    const run = { jobId: 'verify-main-cd34-repeat', tip: 'tipr', logFile, startOffset: 0 };

    const first = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 1000 });
    assert.strictEqual(first.minted.length, 2, JSON.stringify(first.minted));
    // The observer keeps printing the same event; `progressFailedSeen` must stop the re-read (and the
    // unit-key dedupe must stop a re-write even if it did not).
    fs.appendFileSync(logFile, `${progressFailedLines(phaseLog).join('\n')}\n`);
    const second = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 3000 });
    assert.deepStrictEqual(second.minted, []);
    assert.strictEqual((await readRequests(root)).length, 2);
    assert.strictEqual(readLedger(root, run.jobId).units.length, 2);
  });

  test('(2) the section ALONE mints both units (no progress line for the phase)', async () => {
    const root = tmpRoot();
    const logFile = writeSectionRunLog(root, [{ phase: ROOT_PHASE, rc: 1, files: FILES }]);
    const run = { jobId: 'verify-main-cd34-sec', tip: 'tips', logFile, startOffset: 0 };

    const res = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 95 * 60 * 1000 });

    assert.deepStrictEqual(res.minted.map((row) => row.unitKey).sort(), expectedKeys(), JSON.stringify(res.minted));
    assert.strictEqual(res.minted.length, 2);
    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 2);
    assert.deepStrictEqual(requests.map((record) => record.units[0].file).sort(), FILES.slice().sort());
    const ledger = readLedger(root, run.jobId);
    assert.strictEqual(ledger.openSection, null, 'the verdict row closed the section');
    assert.deepStrictEqual(ledger.progressFailedSeen, {}, 'the section source wrote no progress-FAILED mark');
  });

  test('(3) both sources together mint each unit exactly ONCE', async () => {
    const root = tmpRoot();
    const phaseLog = writePhaseLog(root, `${ROOT_PHASE}.log`, FILES, 'run-hermetic');
    const progress = progressFailedLines(phaseLog);
    const section = [`[test-gate] >>> ${ROOT_PHASE}`, ...failedBlock(FILES, 'run-hermetic').split('\n'), `[test-gate] FAIL  ${ROOT_PHASE} (exit 1, 1080s wall, 3995.3 cpu-s, 3.70 cores, idle@start 2.9, foreign-test-procs 9)`];
    const logFile = path.join(root, 'both.log');
    fs.writeFileSync(logFile, `${[...progress, ...section].join('\n')}\n`);
    const run = { jobId: 'verify-main-cd34-both', tip: 'tipb', logFile, startOffset: 0 };

    const res = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 95 * 60 * 1000 });

    assert.deepStrictEqual(res.minted.map((row) => row.unitKey).sort(), expectedKeys(), JSON.stringify(res.minted));
    assert.strictEqual(res.minted.length, 2, 'each unit once, never twice');
    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 2, JSON.stringify(requests.map((record) => record.id)));
    assert.strictEqual(readLedger(root, run.jobId).units.length, 2);
  });

  test('the rc/FLAKY guards hold: a state=finished (rc 0 or 3) line for the phase suppresses the FAILED-event read, and a FLAKY event is never matched', async () => {
    const root = tmpRoot();
    const phaseLog = writePhaseLog(root, `${ROOT_PHASE}.log`, FILES, 'run-hermetic');
    const run = { jobId: 'verify-main-cd34-guards', tip: 'tipg', logFile: null, startOffset: 0 };

    // A phase whose progress line says `state=finished rc=<0|3>` AND whose event says FAILED: the finished
    // source skips rc 0/3 and the FAILED-event source skips the phase too (its log is the same file, and
    // rc 0/3 is not a red a fixer can act on).
    for (const rc of [0, 3]) {
      const logFile = path.join(root, `guards-rc${rc}.log`);
      fs.writeFileSync(logFile, [`[test-gate] progress group=G1 phase=${ROOT_PHASE} state=finished rc=${rc} elapsed=122s bytes=1 log=${phaseLog} event="red"`, ...progressFailedLines(phaseLog)].join('\n') + '\n');
      const res = await streamRed.scanOnce({ root, run: { ...run, jobId: `verify-rc${rc}`, logFile }, nowMs: Date.parse(AT) + 1000 });
      assert.deepStrictEqual(res.minted, [], `rc=${rc} mints nothing`);
    }

    // A FLAKY event (the runner proved the file passed on isolated rerun) is not a FAILED block: unmatched.
    const flakyLog = path.join(root, 'guards-flaky.log');
    fs.writeFileSync(flakyLog, [`[test-gate] progress group=G1 phase=${ROOT_PHASE} state=running elapsed=9s bytes=1 log=${phaseLog} event="[run-hermetic] FLAKY (passed on isolated rerun): ${SHADOW}"`].join('\n') + '\n');
    const flaky = await streamRed.scanOnce({ root, run: { ...run, jobId: 'verify-flaky', logFile: flakyLog }, nowMs: Date.parse(AT) + 1000 });
    assert.deepStrictEqual(flaky.minted, [], 'a FLAKY event mints nothing');
    assert.strictEqual((await readRequests(root)).length, 0);
  });

  test('an UNREADABLE phase log is retried on the next tick rather than marked seen', async () => {
    const root = tmpRoot();
    const missing = path.join(root, 'not-there-yet.log');
    const logFile = path.join(root, 'retry.log');
    fs.writeFileSync(logFile, `${progressFailedLines(missing).join('\n')}\n`);
    const run = { jobId: 'verify-main-cd34-retry', tip: 'tipt', logFile, startOffset: 0 };

    const first = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 1000 });
    assert.deepStrictEqual(first.minted, [], 'the log is not readable yet');
    assert.deepStrictEqual(readLedger(root, run.jobId).progressFailedSeen, {}, 'not marked seen — the next tick retries');

    // The phase's log lands, and the observer repeats its heartbeat: the SAME phase now mints.
    fs.writeFileSync(missing, `${failedBlock(FILES, 'run-hermetic')}\n`);
    fs.appendFileSync(logFile, `${progressFailedLines(missing)[0]}\n`);
    const second = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 2000 });
    assert.strictEqual(second.minted.length, 2, JSON.stringify(second.minted));
    assert.deepStrictEqual(readLedger(root, run.jobId).progressFailedSeen, { [ROOT_PHASE]: true });
  });

  // --- unlisted shapes ---------------------------------------------------------------------------

  test('the `test-suite` runner label is matched too (the regex names both readers)', async () => {
    const root = tmpRoot();
    const phaseLog = writePhaseLog(root, `${ROOT_PHASE}.log`, FILES, 'test-suite');
    const logFile = writeProgressOnlyLog(root, phaseLog, 'ts.log', 'test-suite');
    const run = { jobId: 'verify-main-cd34-ts', tip: 'tipts', logFile, startOffset: 0 };

    const res = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 1000 });
    assert.deepStrictEqual(res.minted.map((row) => row.unitKey).sort(), expectedKeys(), JSON.stringify(res.minted));
  });

  test('a FAILED event from a label the readers do NOT read is ignored', async () => {
    const root = tmpRoot();
    const phaseLog = writePhaseLog(root, `${ROOT_PHASE}.log`, FILES, 'run-hermetic');
    const logFile = path.join(root, 'other-label.log');
    fs.writeFileSync(logFile, [
      `[test-gate] progress group=G1 phase=${ROOT_PHASE} state=running elapsed=9s bytes=1 log=${phaseLog} event="[lint-parallel] FAILED (2 file(s)):"`,
      `[test-gate] progress group=G1 phase=${ROOT_PHASE} state=running elapsed=9s bytes=1 log=${phaseLog} event="[run-hermetic] FAILED (2 items):"`,
    ].join('\n') + '\n');
    const run = { jobId: 'verify-main-cd34-other', tip: 'tipo', logFile, startOffset: 0 };

    const res = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 1000 });
    assert.deepStrictEqual(res.minted, [], 'neither `lint-parallel` nor a non-`file(s)` count is a red the stream reads');
    assert.strictEqual((await readRequests(root)).length, 0);
  });

  test('a legacy ledger (no `progressFailedSeen`) keeps its offset and units, and the new source still fires', async () => {
    const root = tmpRoot();
    const phaseLog = writePhaseLog(root, `${ROOT_PHASE}.log`, FILES, 'run-hermetic');
    const jobId = 'verify-main-cd34-legacy';
    // A ledger written before this change — exactly the real legacy ledger shape.
    const ledgerFile = streamRed.ledgerFile(root, jobId);
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    fs.writeFileSync(ledgerFile, `${JSON.stringify({ verifyJobId: jobId, tip: 'tipold', offset: 100, openSection: null, failingAt: {}, units: [] })}\n`);
    const logFile = path.join(root, 'legacy.log');
    // 100 bytes of already-scanned filler, then the heartbeat.
    const filler = `${'# already scanned\n'.repeat(7)}`;
    assert.ok(Buffer.byteLength(filler) >= 100);
    fs.writeFileSync(logFile, `${filler}${progressFailedLines(phaseLog)[0]}\n`);
    const run = { jobId, tip: 'tipold', logFile, startOffset: 0 };

    const res = await streamRed.scanOnce({ root, run, nowMs: Date.parse(AT) + 1000 });

    assert.deepStrictEqual(res.minted.map((row) => row.unitKey).sort(), expectedKeys(), JSON.stringify(res.minted));
    const ledger = readLedger(root, jobId);
    assert.deepStrictEqual(ledger.progressFailedSeen, { [ROOT_PHASE]: true }, 'the normaliser added the field');
    assert.ok(ledger.offset > 100, 'the offset advanced from the legacy value');
  });

  test('a run log that is a DIRECTORY is a quiet no-op (the read failure path)', async () => {
    const root = tmpRoot();
    const dir = path.join(root, 'im-a-dir');
    fs.mkdirSync(dir);
    const res = await streamRed.scanOnce({ root, run: { jobId: 'verify-main-dir', tip: 't', logFile: dir, startOffset: 0 }, nowMs: Date.parse(AT) + 1000 });
    assert.deepStrictEqual(res.minted, []);
  });
});

// =================================================================================================
// The coverage audit (`streamRed.auditCoverage`, `merge-first.js`) folds in here rather than in
// its own file: the test-file-count ratchet is at its ceiling, so a new `*.test.js` would red it.
// =================================================================================================

// Capture the module's stderr for the duration of `fn` (the audit's LOUD line is its only channel).
async function captureStderr(fn) {
  const saved = process.stderr.write;
  let text = '';
  process.stderr.write = (chunk, ...rest) => { text += String(chunk); void rest; return true; };
  try {
    return { value: await fn(), text };
  } finally {
    process.stderr.write = saved;
  }
}

// A run log built from SECTIONS with the FAILED block and verdict row the audit's reader wants — a
// DIFFERENT shape from `writeRunLog` above (which emits the two progress lines).
function writeCoverageRunLog(root, sections, name = 'verify.log') {
  const lines = [];
  for (const section of sections) {
    lines.push(`[test-gate] >>> ${section.phase}`);
    if (section.extra) lines.push(...section.extra);
    if ((section.files || []).length) lines.push(...failedBlock(section.files, section.label || 'test-suite').split('\n'));
    lines.push(`[test-gate] FAIL  ${section.phase} (exit ${section.rc === undefined ? 1 : section.rc}, 171s wall, 119.9 cpu-s, 0.70 cores, idle@start 0.1, foreign-test-procs 22)`);
  }
  const file = path.join(root, name);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

describe('auditCoverage: every red ends in a request, a quarantine or a hold', () => {
  test('(1) open requests + a quarantine row + a hold identity cover everything → uncovered = [], nothing written', async () => {
    const root = tmpRoot();
    const jobId = 'verify-main-cov-all';
    // U is covered by an OPEN fix-request…
    fixRequest.writeFixRequest(root, { kind: 'quarantine_fix', units: [unitFor(U)], verifierTip: 'tip', reason: 'pre_existing' });
    // …V is quarantined in the run log itself…
    const logFile = writeCoverageRunLog(root, [{ phase: PHASE, rc: 1, files: [U, V, W], extra: [`quarantined: ${V} :: flaky under load; not counted as a failure`] }]);
    // …and W is a fence hold identity (written through the module's own writer, never by hand).
    fenceStatus.noteFenceObservation(root, { holdIdentities: [failureIdentity.identityKey({ kind: 'test', phase: PHASE, key: W })] });

    const { value: res, text } = await captureStderr(() => streamRed.auditCoverage({ root, verifyJobId: jobId, tip: 'tip', logFile, startOffset: 0, nowMs: Date.parse(AT) + 90 * 60 * 1000 }));

    assert.deepStrictEqual(res.uncovered, [], JSON.stringify(res));
    assert.deepStrictEqual(res.failing.map((entry) => entry.file).sort(), [U, V, W].sort());
    assert.strictEqual(text, '', 'nothing is printed when every red is covered');
    assert.strictEqual((await readRequests(root)).length, 1, 'no backstop request was written');
    assert.strictEqual(fs.existsSync(streamRed.ledgerFile(root, jobId)), false, 'no ledger either');
  });

  test('(1b) `holdIdentities` passed IN overrides the fence state', async () => {
    const root = tmpRoot();
    const jobId = 'verify-main-cov-passedin';
    const logFile = writeCoverageRunLog(root, [{ phase: PHASE, rc: 1, files: [U] }]);

    const res = await streamRed.auditCoverage({
      root, verifyJobId: jobId, tip: 'tip', logFile, startOffset: 0,
      holdIdentities: [failureIdentity.identityKey({ kind: 'test', phase: PHASE, key: U })], nowMs: Date.parse(AT) + 1000,
    });

    assert.deepStrictEqual(res.uncovered, []);
    assert.strictEqual((await readRequests(root)).length, 0);
  });

  test('(2) one file covered by NOTHING → LOUD line, one backstop request, a confirmed ledger row; a second audit writes nothing', async () => {
    const root = tmpRoot();
    const jobId = 'verify-main-cov-miss';
    // U is covered by an open request; V is covered by nothing at all.
    fixRequest.writeFixRequest(root, { kind: 'quarantine_fix', units: [unitFor(U)], verifierTip: 'tip', reason: 'pre_existing' });
    const logFile = writeCoverageRunLog(root, [{ phase: PHASE, rc: 1, files: [U, V] }]);
    const args = { root, verifyJobId: jobId, tip: 'tipcd34', logFile, startOffset: 0, nowMs: Date.parse(AT) + 90 * 60 * 1000 };

    const { value: res, text } = await captureStderr(() => streamRed.auditCoverage(args));

    assert.deepStrictEqual(res.uncovered, [{ file: V, phase: PHASE }], JSON.stringify(res));
    assert.match(text, /\[stream-red\] UNCOVERED red: verify=verify-main-cov-miss phase=ctm-tests file=.+ — no fix-request, quarantine or hold identity/);
    assert.strictEqual((text.match(/UNCOVERED red/g) || []).length, 1, 'exactly one loud line');

    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 2, JSON.stringify(requests.map((record) => record.id)));
    const backstop = requests.find((record) => record.reason === 'coverage_backstop');
    assert.ok(backstop, 'a backstop request was written');
    assert.deepStrictEqual(backstop.units.map((unit) => unit.file), [V]);
    assert.strictEqual(backstop.verifierTip, 'tipcd34');
    assert.deepStrictEqual(backstop.evidence, { coverageBackstop: true, verifyJobId: jobId, phase: PHASE });

    const ledger = readLedger(root, jobId);
    const row = ledger.units.find((entry) => entry.requestId === backstop.id);
    assert.strictEqual(row.confirmed, true, 'the row is confirmed — finishRun must never close it');
    assert.strictEqual(row.created, true);
    assert.strictEqual(row.backstop, true);
    assert.strictEqual(row.phase, PHASE);
    assert.strictEqual(typeof row.mintedAt, 'string');

    // Idempotent: the second audit finds the ledger row and writes/prints nothing.
    const second = await captureStderr(() => streamRed.auditCoverage(args));
    assert.deepStrictEqual(second.value.uncovered, [], 'the backstop request now covers it');
    assert.strictEqual(second.text, '');
    assert.strictEqual((await readRequests(root)).length, 2, 'still exactly two requests');
    assert.strictEqual(readLedger(root, jobId).units.length, 1, 'the backstop row is the ledger’s only entry');

    // A settled run does not close the backstop (its row is confirmed).
    const finished = await streamRed.finishRun({ root, verifyJobId: jobId });
    assert.deepStrictEqual(finished.closed, []);
    const after = (await readRequests(root)).find((record) => record.id === backstop.id);
    assert.strictEqual(after.closed, undefined, 'the backstop stays open');
  });

  test('(3) a file the run QUARANTINED in its own log is covered — even though the FAILED block still names it', async () => {
    const root = tmpRoot();
    const jobId = 'verify-main-cov-quar';
    const logFile = writeCoverageRunLog(root, [{ phase: PHASE, rc: 1, files: [U], extra: [`quarantined: ${U} :: known-flaky, quarantined this run; not counted as a failure`] }]);

    const res = await streamRed.auditCoverage({ root, verifyJobId: jobId, tip: 'tip', logFile, startOffset: 0, nowMs: Date.parse(AT) + 1000 });

    assert.deepStrictEqual(res.uncovered, [], JSON.stringify(res));
    assert.deepStrictEqual(res.failing.map((entry) => entry.file), [U]);
    assert.strictEqual((await readRequests(root)).length, 0);
  });

  test('(4) a file named by a hold identity is covered', async () => {
    const root = tmpRoot();
    const jobId = 'verify-main-cov-hold';
    const logFile = writeCoverageRunLog(root, [{ phase: PHASE, rc: 1, files: [U] }]);
    const hold = failureIdentity.identityKey({ kind: 'test', phase: PHASE, key: U });

    const res = await streamRed.auditCoverage({ root, verifyJobId: jobId, tip: 'tip', logFile, startOffset: 0, holdIdentities: [hold], nowMs: Date.parse(AT) + 1000 });

    assert.deepStrictEqual(res.uncovered, []);
    assert.strictEqual((await readRequests(root)).length, 0);
  });

  test('(4b) a hold identity spelled with the project dir covers a repo-relative red (the two spellings unify)', async () => {
    const root = tmpRoot();
    const jobId = 'verify-main-cov-spell';
    // The run log's phase is `root-selected` (repo-relative rows) while the hold key carries the project dir.
    const logFile = writeCoverageRunLog(root, [{ phase: 'root-selected', rc: 1, files: ['tests/shadow-neutralize.test.js'] }]);
    const hold = failureIdentity.identityKey({ kind: 'test', phase: 'root-selected', key: `${CTM_DIR}/tests/shadow-neutralize.test.js` });

    const res = await streamRed.auditCoverage({ root, verifyJobId: jobId, tip: 'tip', logFile, startOffset: 0, holdIdentities: [hold], nowMs: Date.parse(AT) + 1000 });

    assert.deepStrictEqual(res.uncovered, [], JSON.stringify(res));
  });

  test('a progress-FAILED phase whose section is NOT in the run log is still audited via its own phase log', async () => {
    const root = tmpRoot();
    const jobId = 'verify-main-cov-phase-log';
    // The progress-only shape: only the observer heartbeat names the phase; its section never reaches the run log.
    const phaseLog = writePhaseLog(root, 'root-selected.log', ['tests/shadow-neutralize.test.js'], 'run-hermetic');
    const logFile = path.join(root, 'run.log');
    fs.writeFileSync(logFile, `[test-gate] progress group=planned phase=root-selected state=running elapsed=1078s bytes=1 log=${phaseLog} event="[run-hermetic] FAILED (1 file(s)):"\n`);

    const { value: res, text } = await captureStderr(() => streamRed.auditCoverage({ root, verifyJobId: jobId, tip: 'tip', logFile, startOffset: 0, holdIdentities: [], nowMs: Date.parse(AT) + 1000 }));

    assert.deepStrictEqual(res.uncovered, [{ file: 'tests/shadow-neutralize.test.js', phase: 'root-selected' }], JSON.stringify(res));
    assert.match(text, /UNCOVERED red/);
    assert.strictEqual((await readRequests(root)).length, 1);
  });

  test('a missing log, a missing job id, and a `startOffset` past EOF are all quiet no-ops', async () => {
    const root = tmpRoot();
    const logFile = writeCoverageRunLog(root, [{ phase: PHASE, rc: 1, files: [U] }]);

    assert.deepStrictEqual(await streamRed.auditCoverage({ root, verifyJobId: 'j', tip: 't', logFile: path.join(root, 'nope.log') }), { failing: [], uncovered: [] });
    assert.deepStrictEqual(await streamRed.auditCoverage({ root, logFile }), { failing: [], uncovered: [] });
    // Offset past the end: nothing of THIS run to audit → the earlier bytes are not re-reported.
    const past = fs.statSync(logFile).size + 1000;
    assert.deepStrictEqual((await streamRed.auditCoverage({ root, verifyJobId: 'j2', tip: 't', logFile, startOffset: past })).uncovered, []);
    assert.strictEqual((await readRequests(root)).length, 0);
  });

  test('a run log that is a DIRECTORY, or a phase that named no file at all, is a quiet no-op', async () => {
    const root = tmpRoot();
    const dir = path.join(root, 'im-a-dir');
    fs.mkdirSync(dir);
    assert.deepStrictEqual(await streamRed.auditCoverage({ root, verifyJobId: 'j', tip: 't', logFile: dir }), { failing: [], uncovered: [] });

    // A phase the gate marked `failing:` but which named no test file (a routing/lint failure): nothing to audit.
    const logFile = path.join(root, 'failing-only.log');
    fs.writeFileSync(logFile, [`[test-gate] failing: phase=${PHASE} rc=2 at=${AT}`, `[test-gate] >>> ${PHASE}`, '[test-gate] FAIL  ctm-tests (exit 2, 1s wall, 0.1 cpu-s)'].join('\n') + '\n');
    const res = await streamRed.auditCoverage({ root, verifyJobId: 'j3', tip: 't', logFile, startOffset: 0 });
    assert.deepStrictEqual(res, { failing: [], uncovered: [] });
    assert.strictEqual((await readRequests(root)).length, 0);
  });

  test('a backstop whose request already exists is reused, not duplicated — even when the ledger is gone', async () => {
    const root = tmpRoot();
    const jobId = 'verify-main-cov-reuse';
    // `parseLogFailures` reads a `[...] FAILED (N file(s)):` block from ANY label at a gate phase, so a
    // `[lint-parallel]` header IS a red — the audit's own reader decides, not the `stream-red` regexes.
    const logFile = writeCoverageRunLog(root, [{ phase: PHASE, rc: 1, files: [U], label: 'lint-parallel' }]);
    const args = { root, verifyJobId: jobId, tip: 't', logFile, startOffset: 0, holdIdentities: [] };

    const res = await streamRed.auditCoverage({ ...args, nowMs: Date.parse(AT) + 1000 });
    assert.deepStrictEqual(res.uncovered.map((entry) => entry.file), [U], JSON.stringify(res));

    // Drop the ledger and audit again: the file is now covered by the backstop REQUEST, so nothing is
    // reported and `writeFixRequest` is never reached — idempotence does not lean on the ledger alone.
    fs.rmSync(streamRed.ledgerFile(root, jobId));
    const again = await captureStderr(() => streamRed.auditCoverage({ ...args, nowMs: Date.parse(AT) + 2000 }));
    assert.deepStrictEqual(again.value.uncovered, [], 'the open backstop covers it');
    assert.strictEqual(again.text, '', 'and nothing is printed again');
    assert.strictEqual((await readRequests(root)).length, 1, 'still exactly one request file');
  });

  test('the switch OFF makes the audit a total no-op', async () => {
    const root = tmpRoot();
    const logFile = writeCoverageRunLog(root, [{ phase: PHASE, rc: 1, files: [U, V] }]);

    await withStreamReds('0', async () => {
      const res = await captureStderr(() => streamRed.auditCoverage({ root, verifyJobId: 'verify-off', tip: 't', logFile, startOffset: 0 }));
      assert.deepStrictEqual(res.value, { failing: [], uncovered: [] });
      assert.strictEqual(res.text, '');
    });
    assert.strictEqual((await readRequests(root)).length, 0);
    assert.strictEqual(fs.existsSync(streamRed.ledgerFile(root, 'verify-off')), false);
  });
});

// =================================================================================================
// The final scan, through the real verifier seam. The run ends with the `planned` group's
// section never dumped, so this scan is the last chance to mint the red before the settle absorbs it.
// =================================================================================================

describe('runVerifier runs ONE final scanOnce before the settle', () => {
  const DEBT_TEST = `${CTM_DIR}/tests/never-block-debt.test.js`;
  // A FAIL whose transcript names ONE failing test file under a gate phase — the settle's quarantine debt.
  const NO_NEW = { newFailing: [], unresolvedFailing: [], lintNew: [], inconclusiveOnBase: [], baseRed: [], lintBaseRed: [], skipped: null };

  function ctxFor(world) {
    const root = landingDir(world);
    fs.mkdirSync(root, { recursive: true });
    return { cwd: world.repo, root, common: path.join(world.repo, '.git') };
  }
  function advanceWorld() {
    mergeFirst.verifierReset();
    const world = mkWorld();
    const ctx = ctxFor(world);
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    const moved = advanceTarget(world, 'other.txt', 'moved\n', 'main: the tip nobody has verified');
    return { ctx, moved };
  }
  function failingGate() {
    return (gateCtx) => {
      // The whole section INCLUDING its verdict row — that row is what lets the SECTION source mint, and
      // on the real run it is written AFTER the last tick scan (the progress-only shape this seam exists for).
      fs.writeFileSync(gateCtx.logFile, [
        '[test-gate] >>> ctm-selected',
        '[ctm-selected] FAILED (1 file(s)):',
        `  - ${DEBT_TEST}`,
        '[test-gate] FAIL  ctm-selected (exit 1, 171s wall, 119.9 cpu-s, 0.70 cores, idle@start 0.1, foreign-test-procs 22)',
        '',
      ].join('\n'));
      return { verdict: 'FAIL', reason: null, seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null };
    };
  }
  function stubGate(t, runGate) {
    const saved = gate.runGate;
    t.after(() => { gate.runGate = saved; });
    gate.runGate = runGate;
  }
  function stubTriage(t, value) {
    const saved = triage.triageFailures;
    t.after(() => { triage.triageFailures = saved; });
    triage.triageFailures = async () => value;
  }

  test('the final scan runs with the run descriptor, and the settle ABSORBS what it minted (one request, not two)', async (t) => {
    const { ctx, moved } = advanceWorld();
    stubGate(t, failingGate());
    stubTriage(t, NO_NEW);

    const calls = [];
    // The live tick is silenced (the progress-only shape: every tick scan ran before the red existed); the FINAL
    // scan is the REAL module, so the seam is exercised end to end.
    const deps = { streamRed: { tick: () => Promise.resolve({ minted: [] }), scanOnce: (args) => { calls.push(args); return streamRed.scanOnce(args); } } };

    assert.strictEqual(mergeFirst.verifierTick(ctx, null, deps), moved, 'a run is due on the unverified tip');
    const result = await mergeFirst.verifierSettled();
    assert.strictEqual(result.verdict, 'FAIL');

    assert.strictEqual(calls.length, 1, 'exactly one final scan');
    assert.strictEqual(calls[0].root, ctx.root);
    assert.strictEqual(calls[0].run.jobId, mergeFirst.verifierJobId('main', moved));
    assert.ok(fs.existsSync(calls[0].run.logFile));

    const requests = (await readRequests(ctx.root)).filter((record) => record.kind === 'quarantine_fix');
    assert.strictEqual(requests.length, 1, JSON.stringify(requests.map((record) => record.id)));
    assert.deepStrictEqual(requests[0].units.map((unit) => unit.file), [DEBT_TEST]);
    assert.ok(requests[0].provisional, 'the request is the PROVISIONAL one the final scan minted');
    assert.strictEqual(requests[0].provisional.confirmed, true, 'the settle promoted it rather than writing a second');
    assert.ok(requests[0].quarantineJobId, 'and filled in the quarantine job');
  });

  test('with the switch OFF the final scan mints nothing — the settle writes the request alone (no `provisional`)', async (t) => {
    const { ctx, moved } = advanceWorld();
    stubGate(t, failingGate());
    stubTriage(t, NO_NEW);

    const calls = [];
    const deps = { streamRed: { tick: () => Promise.resolve({ minted: [] }), scanOnce: (args) => { calls.push(args); return streamRed.scanOnce(args); } } };

    await withStreamReds('0', async () => {
      assert.strictEqual(mergeFirst.verifierTick(ctx, null, deps), moved);
      const result = await mergeFirst.verifierSettled();
      assert.strictEqual(result.verdict, 'FAIL');
    });

    // The seam still calls scanOnce (it is guarded by the run, not the flag) — but the scan is a no-op.
    assert.strictEqual(calls.length, 1);
    const requests = (await readRequests(ctx.root)).filter((record) => record.kind === 'quarantine_fix');
    assert.strictEqual(requests.length, 1, 'the settle still wrote its request');
    assert.strictEqual(requests[0].provisional, undefined, 'nothing was streamed');
  });
});
