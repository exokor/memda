'use strict';
// @test-inputs: ../packages/ctm/tests-integration/browser-use-adapter.chromium.test.js ../packages/ctm/tests-integration/browser-auth-handoff.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter, getEventListeners } = require('node:events');
const { execFile, spawn } = require('node:child_process');
const { TestProcessLauncher, ChildProcessRegistry, spawnDetachedWithSignalForwarding, parseTapRecords, classifyAttempt } = require('../tools/test-process-launcher');
const { TestResourceScheduler } = require('../tools/test-resource-scheduler');
const { validateTestResult } = require('../tools/test-result-schema');
const { fileTimeoutMsFor, tierForFile } = require('../tools/lib-test-env');
const { runProjectTestFiles, shadowCompareAttemptVerdict } = require('../tools/test-runner-adapter');
function inheritedProducerEnv() {
  return { PATH: process.env.PATH, ...Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => key.startsWith('CTM_TEST_BROKER_') || key === 'CTM_TEST_SLOT_RESERVATION')) };
}
async function runNaturalProducer(t, failing) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-natural-producer-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'tests-integration'));
  const registeredPath = path.join(root, 'registered.jsonl');
  const executedPath = path.join(root, 'executed.jsonl');
  const suites = Array.from({ length: 100 }, (_, index) => `suite-${String(index + 1).padStart(3, '0')}`);
  const inventory = suites.flatMap((_, index) => Array.from({ length: 10 }, (_, leaf) =>
    `case-${String(index + 1).padStart(3, '0')}-${String(leaf + 1).padStart(3, '0')}`));
  const file = writeFixture(root, `tests-integration/${failing ? 'fail' : 'pass'}-100.test.js`, `
    const { describe, test } = require('node:test');
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const registered = ${JSON.stringify(registeredPath)};
    const executed = ${JSON.stringify(executedPath)};
    fs.writeFileSync(registered, ''); fs.writeFileSync(executed, '');
    for (let s = 1; s <= 100; s += 1) {
      const suiteId = 'suite-' + String(s).padStart(3, '0');
      describe(suiteId, () => {
        for (let c = 1; c <= 10; c += 1) {
          const id = 'case-' + String(s).padStart(3, '0') + '-' + String(c).padStart(3, '0');
          test(id, () => {
            fs.appendFileSync(executed, JSON.stringify({ id }) + '\\n');
            if (${failing} && s === 100 && c === 10) assert.fail('intentional failing tail control');
          });
          fs.appendFileSync(registered, JSON.stringify({ kind: 'case', id }) + '\\n');
        }
      });
      fs.appendFileSync(registered, JSON.stringify({ kind: 'suite', id: suiteId }) + '\\n');
    }
  `);
  const captured = [];
  const receipt = await runProjectTestFiles({
    project: 'ctm', projectRoot: root, repoRoot: path.resolve(__dirname, '..'), files: [file],
    concurrency: 1, attempts: 1, noCache: true, quiet: true, lane: 'integration',
    runRoot: path.join(root, 'run'), resultPath: path.join(root, 'result.json'), timingsPath: path.join(root, 'timings.json'),
    flakyLedgerPath: path.join(root, 'flaky.jsonl'), streaksPath: path.join(root, 'streaks.json'), baseEnv: inheritedProducerEnv(),
    spawnImpl(command, args, options) {
      captured.push({ command, args, inheritedReservation: Boolean(options.env.CTM_TEST_SLOT_RESERVATION) });
      return require('node:child_process').spawn(command, args, options);
    },
  });
  const row = receipt.result.tests[0];
  const attempt = row.attempts[0];
  const output = fs.readFileSync(attempt.outputPath, 'utf8');
  const registered = fs.readFileSync(registeredPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const executed = fs.readFileSync(executedPath, 'utf8').trim().split('\n').map(line => JSON.parse(line).id);
  const reported = [...output.matchAll(/^ {4}(?:not )?ok \d+ - (case-\d+-\d+)\r?$/gm)].map(match => match[1]);
  const reportedSuites = [...output.matchAll(/^(?:not )?ok \d+ - (suite-\d+)\r?$/gm)].map(match => match[1]);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].args.includes('--test-force-exit'), false, 'actual non-unit argv must naturally exit');
  assert.equal(captured[0].inheritedReservation, true, 'nested canonical child must preserve the admitted broker reservation');
  assert.ok(captured[0].args.includes('--test-concurrency=1'));
  assert.ok(captured[0].args.includes('--test-timeout=300000'));
  assert.equal(attempt.processTimeoutMs, 300_250);
  assert.deepEqual(registered.filter(item => item.kind === 'case').map(item => item.id), inventory);
  assert.deepEqual(registered.filter(item => item.kind === 'suite').map(item => item.id), suites);
  assert.deepEqual(executed, inventory);
  assert.deepEqual(reported, inventory);
  assert.deepEqual(reportedSuites, suites);
  assert.equal(new Set(reported).size, 1000);
  assert.equal(new Set(reportedSuites).size, 100);
  assert.match(output, /^1\.\.100$/m);
  for (const [key, count] of Object.entries({ tests: 1000, suites: 100, pass: failing ? 999 : 1000, fail: failing ? 1 : 0, cancelled: 0, skipped: 0, todo: 0 })) {
    assert.match(output, new RegExp(`^# ${key} ${count}$`, 'm'));
  }
  assert.equal(receipt.exitCode, failing ? 1 : 0);
  assert.equal(attempt.exitCode, failing ? 1 : 0);
  assert.equal(row.verdict, failing ? 'FAIL' : 'PASS');
  assert.equal(row.attempts.length, 1);
  assert.equal(receipt.result.cachedCount, 0);
  for (const key of ['timedOut', 'postTestStall', 'terminalExitStall', 'cancelled', 'outputTruncated']) assert.equal(attempt[key], false, key);
  assert.equal(attempt.cleanup.ok, true);
  assert.equal(attempt.cleanup.terminal, true);
  assert.deepEqual(receipt.result.resources.scheduler.active, []);
  if (failing) {
    assert.ok(attempt.failed.some(item => item.test === 'case-100-010'));
    assert.match(attempt.failureOutput, /intentional failing tail control/);
  }
  process.stdout.write(`P1_PRODUCER_EVIDENCE ${JSON.stringify({ failing, captured, inventory, registered, executed, reported, reportedSuites, output, receipt: receipt.result })}\n`);
}
// ---------------------------------------------------------------------------
// The reason-bearing opt-in declaration.
//
// The two real-browser CTM files gate their host-only scenarios on
// CTM_TEST_REAL_BROWSER === '1' and skip them otherwise, and such a skip currently
// carries no reason -- so neither the native TAP record nor the receipt can say WHY
// the work was skipped. This case runs the two ACTUAL files through the real
// `runProjectTestFiles` pipeline in a private world and requires all 12 gated
// declarations to carry the exact opt-in reason, independently in the native TAP text
// and in `receipt.skips`. The producer sources are not edited here.
// ---------------------------------------------------------------------------
const OPT_IN_SKIP_REASON = 'real-browser certification requires CTM_TEST_REAL_BROWSER=1';
const CHROMIUM_OPT_IN_FILE = 'tests-integration/browser-use-adapter.chromium.test.js';
const HANDOFF_OPT_IN_FILE = 'tests-integration/browser-auth-handoff.test.js';
// The literal gated inventory, read off the two sources: gated FILE + literal NAME --
// never a substring scan and never a grep count.
const OPT_IN_DECLARATIONS = Object.freeze([
  { file: CHROMIUM_OPT_IN_FILE, name: 'real Chromium navigate/observe returns bounded untrusted facts without secrets and fences redirect' },
  { file: CHROMIUM_OPT_IN_FILE, name: 'real Chromium exposes stable bounded refs, typed actions, and authoritative auth predicates' },
  { file: CHROMIUM_OPT_IN_FILE, name: 'observation discards facts when a marked node is replaced between capture and handle verification' },
  { file: CHROMIUM_OPT_IN_FILE, name: 'Atlassian auth predicate rejects 2xx marketing pages without source-authoritative protected evidence' },
  { file: CHROMIUM_OPT_IN_FILE, name: 'real Chromium close leaves no process in the browser group and no open stdio' },
  { file: CHROMIUM_OPT_IN_FILE, name: 'real Chromium observation stays bounded without querySelectorAll, innerText, or parsing oversized hrefs' },
  { file: CHROMIUM_OPT_IN_FILE, name: 'real Chromium hanging evaluate is closed, rotated, and never reused after timeout' },
  { file: CHROMIUM_OPT_IN_FILE, name: 'real Chromium lost without close (browser process killed) still leaves no group member and no open stdio' },
  { file: CHROMIUM_OPT_IN_FILE, name: 'real Chromium broker recovers profile after process loss with fresh page/navigation/lease identity' },
  { file: CHROMIUM_OPT_IN_FILE, name: 'real Chromium same-URL document replacement stales the old ref while same-document changes do not' },
  { file: CHROMIUM_OPT_IN_FILE, name: 'real Chromium redirect consent retry admits separately granted SSO origin but fences a third origin' },
  { file: HANDOFF_OPT_IN_FILE, name: 'real SSO-shaped managed profile hides user authentication and validates it after CTM/browser restart' },
]);
async function runRetainedReportTransport(t, complete) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-retained-report-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const file = writeFixture(root, 'natural.test.js', "require('node:test')('actual natural report', () => {});\n");
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  let wrapper;
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 1 }), registry, noCache: true,
    terminalExitGraceMs: 100, postTestStallGraceMs: 100, reportGraceMs: 100, cancelGraceMs: 100, /* timing-keep: one-sided; the wrapper's live interval never lets it exit, a grace only ends it sooner */
    spawnImpl(command, args, options) {
      // A real public child produces natural TAP. Its transport owns a live
      // interval after report delivery; only the launcher's existing guards stop it.
      const source = `
        const { spawn } = require('node:child_process');
        const child = spawn(process.execPath, ${JSON.stringify(args)}, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        child.stdout.on('data', chunk => { output += chunk; });
        child.stderr.pipe(process.stderr);
        child.on('close', (code, signal) => {
          if (code !== 0 || signal) { process.exitCode = code || 1; return; }
          process.stdout.write(${complete} ? output : output.slice(0, output.indexOf('1..1\\n')));
          setInterval(() => {}, 1000);
        });
      `;
      wrapper = require('node:child_process').spawn(command, ['-e', source], options);
      return wrapper;
    },
  });
  const result = await launcher.runSuite({
    project: 'ctm', rootDir: root, runRoot, lane: 'integration', mode: 'release',
    files: [{ file, resources: ['pure'], attempts: 1 }], baseEnv: { PATH: process.env.PATH },
    tree: 'a'.repeat(40), artifactDigest: 'b'.repeat(64),
  });
  const attempt = result.tests[0].attempts[0];
  const registryRow = registry.snapshot().children[0];
  assert.equal(attempt.terminalExitStall, complete);
  assert.equal(attempt.terminalExitStall, registryRow.terminalExitStall);
  assert.equal(registryRow.state, 'finished');
  assert.equal(wrapper.signalCode, 'SIGTERM');
  assert.equal(attempt.postTestStall, !complete);
  assert.equal(result.verdict, complete ? 'PASS' : 'FAIL');
  assert.deepEqual(shadowCompareAttemptVerdict(attempt), { ok: true, explicit: complete ? 'PASS' : 'FAIL', legacy: complete ? 'PASS' : 'FAIL' });
  assert.equal(attempt.cleanup.ok, true);
  assert.equal(attempt.cleanup.terminal, true);
  assert.deepEqual(result.resources.scheduler.active, []);
  const output = fs.readFileSync(attempt.outputPath, 'utf8');
  assert.match(output, /^ok 1 - actual natural report$/m);
  if (complete) assert.match(output, /^# tests 1$/m);
  else { assert.doesNotMatch(output, /^# tests /m); assert.equal(attempt.exitHang, true); }
  process.stdout.write(`P1_TRANSPORT_EVIDENCE ${JSON.stringify({ complete, result, registryRow, output })}\n`);
}
// A fake slotBroker whose acquire()
// stays pending until grant() is called, or rejects (AbortError) if the
// caller's signal aborts -- lets these tests control the lease-wait timing
// precisely, independent of a real HostSlotBroker's directory/idle mechanics.
function makeManualBroker() {
  let resolveGate;
  let rejectGate;
  const gate = new Promise((resolve, reject) => { resolveGate = resolve; rejectGate = reject; });
  return {
    async acquire({ signal } = {}) {
      if (signal) {
        if (signal.aborted) {
          const error = new Error('aborted');
          error.name = 'AbortError';
          throw error;
        }
        signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          rejectGate(error);
        }, { once: true });
      }
      await gate;
      return { slot: 0, ports: { start: 42000, end: 42063 }, release: () => {} };
    },
    held: () => 0,
    grant() { resolveGate(); },
  };
}
function writeFixture(root, name, source) {
  const file = path.join(root, name);
  fs.writeFileSync(file, source);
  return file;
}
// Starvation-attributed verdicts. A fake child
// that never exits on its own -- always killed at the launcher's own ceiling --
// paired with an injected execFileImpl standing in for `ps`, so cpuSecondsAtKill
// is fully controlled without any real process/CPU timing.
function makeHangingChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  let closed = false;
  child.kill = (signal) => {
    if (!closed) {
      closed = true;
      process.nextTick(() => { child.signalCode = signal; child.emit('close', null, signal); });
    }
    return true;
  };
  return child;
}
function makeCpuExecFile(cpuSecondsByPgid) {
  return (file, args, options, callback) => {
    const rows = Object.entries(cpuSecondsByPgid).map(([pgid, seconds]) => {
      const mins = Math.floor(seconds / 60);
      const secs = seconds - mins * 60;
      const time = `${mins}:${secs.toFixed(2).padStart(5, '0')}`;
      return `${pgid}  1  ${pgid}  ${time}  fake starved child`;
    });
    const table = ['PID  PPID PGID TIME     COMMAND', ...rows].join('\n');
    setImmediate(() => callback(null, table));
    return { on: () => {} };
  };
}
test('non-unit natural producer reports every registered and executed identity in 100 suites', async (t) => {
  await runNaturalProducer(t, false);
});
test('non-unit natural producer preserves the actual failing tail and every identity', async (t) => {
  await runNaturalProducer(t, true);
});
test('all 12 gated real-browser declarations carry their opt-in reason natively and in the receipt', { timeout: 300_000 }, async () => {
  // This case's ONE comparison, and its ONE ordering: both sides are sorted by
  // file+name and duplicates are KEPT, so the verdict is about content -- each gated
  // declaration exactly once, as a SKIP, with its own reason -- never about the order
  // the two real children happened to report in. No new file, export or production API.
  const byFileThenName = (a, b) => (a.file === b.file ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : (a.file < b.file ? -1 : 1));
  const expectedInventory = OPT_IN_DECLARATIONS
    .map(({ file, name }) => ({ file, name, kind: 'SKIP', reason: OPT_IN_SKIP_REASON }))
    .sort(byFileThenName);
  const assertReasonBearingOptInInventory = (observed, label) => assert.deepEqual([...observed].sort(byFileThenName), expectedInventory,
    `${label}: every gated declaration must appear exactly once, as a SKIP, carrying its own opt-in reason`);
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-optin-skip-reason-')));
  const realRepo = fs.realpathSync(path.resolve(__dirname, '..'));
  const realProjectRoot = path.join(realRepo, require('../tools/lib-repo-layout').projectDirs(realRepo).ctm);
  const runRoot = path.join(base, 'run');
  fs.mkdirSync(runRoot, { recursive: true });
  // The ONE seam: a REAL spawn wrapper that forwards command/arguments/environment
  // VERBATIM (nothing is filtered or rewritten) and only records what the pipeline
  // handed it, so the composed child env asserted below is a fact of the child that
  // really ran.
  const launched = [];
  const observingSpawn = (command, args, options) => {
    const child = spawn(command, args, options);
    launched.push({ child, command, args: [...args], env: { ...options.env } });
    return child;
  };
  let worldCleanupEligible = false;
  try {
    const receipt = await runProjectTestFiles({
      project: 'ctm',
      projectRoot: realProjectRoot,
      repoRoot: realRepo,
      files: [CHROMIUM_OPT_IN_FILE, HANDOFF_OPT_IN_FILE],
      mode: 'development',
      lane: 'integration',
      runRoot,
      // Every owned ledger/result/timing/timing-streak path is inside this private
      // world: no real cache ledger, no real quarantine file, nothing in-tree.
      resultPath: path.join(base, 'result.json'),
      timingsPath: path.join(base, 'timings.json'),
      streaksPath: path.join(base, 'quarantine-streaks.json'),
      flakyLedgerPath: path.join(base, 'flake-events.jsonl'),
      quarantinePath: path.join(base, 'quarantine.json'),
      attempts: 1,
      noCache: true,
      quiet: true,
      // The producer's own broker/SLOT ancestry, unchanged: no private broker, no
      // --no-broker, no width of this case's own, no release mode (which would switch
      // the gate ON) and no tree/artifactDigest override -- the real checkout's own
      // identity is what these real children inherit.
      baseEnv: inheritedProducerEnv(),
      spawnImpl: observingSpawn,
    });
    // ---- collect EVERY observation before the first comparison ----
    const rowByFile = new Map(receipt.result.tests.map((row) => [row.file, row]));
    const artifacts = [CHROMIUM_OPT_IN_FILE, HANDOFF_OPT_IN_FILE].map((rel) => {
      const row = rowByFile.get(rel) || null;
      const attempt = row && Array.isArray(row.attempts) ? row.attempts[0] : null;
      const outputPath = attempt ? attempt.outputPath : null;
      // The attempt's OWN retained TAP artifact, read while this private world still
      // exists and parsed with the launcher's own `parseTapRecords` -- never re-derived
      // from the receipt, and never written to by this case.
      const text = outputPath && fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8') : null;
      return { rel, row, attempt, outputPath, text, records: text === null ? [] : parseTapRecords(text) };
    });
    const nativeRecords = artifacts.flatMap(({ rel, records }) => records.map((record) => ({ file: rel, ...record })));
    // All 12 native SKIP rows AND the receipt's own skip rows are collected first, so
    // the inventory comparison reports every blank reason at once.
    const nativeSkips = nativeRecords.filter((record) => record.skip !== null)
      .map((record) => ({ file: record.file, name: record.name, kind: record.skip, reason: record.skipReason }));
    // The receipt's OWN rows, unmodified: the launcher's own skip projection, read
    // verbatim and compared independently of the native text above.
    const receiptSkips = receipt.result.skips.map((skip) => ({ file: skip.file, name: skip.name, kind: skip.kind, reason: skip.reason }));
    const optInNames = new Set(OPT_IN_DECLARATIONS.map(({ name }) => name));
    const spawnFacts = launched.map(({ command, args, env }) => ({
      command,
      file: args[args.length - 1],
      reporter: args.includes('--test-reporter=tap'),
      realBrowser: env.CTM_TEST_REAL_BROWSER,
      hermetic: env.CTM_TEST_HERMETIC,
      puppeteerCacheDir: env.PUPPETEER_CACHE_DIR ?? null,
      reservation: Boolean(env.CTM_TEST_SLOT_RESERVATION),
    }));
    const childExits = launched.map(({ child }) => ({ exitCode: child.exitCode, signal: child.signalCode }));
    const attemptTruth = artifacts.map(({ rel, row, attempt }) => ({
      rel,
      rowVerdict: row ? row.verdict : null,
      attempts: row && Array.isArray(row.attempts) ? row.attempts.length : 0,
      verdict: attempt ? attempt.verdict : null,
      exitCode: attempt ? attempt.exitCode : null,
      signal: attempt ? attempt.signal : null,
      timedOut: attempt ? attempt.timedOut : null,
      cancelled: attempt ? attempt.cancelled : null,
      exitHang: attempt ? attempt.exitHang : null,
      postTestStall: attempt ? attempt.postTestStall : null,
      cleanupOk: attempt && attempt.cleanup ? attempt.cleanup.ok : null,
      cleanupTerminal: attempt && attempt.cleanup ? attempt.cleanup.terminal : null,
    }));
    const facts = JSON.stringify({
      spawnFacts, childExits, attemptTruth, nativeSkips, receiptSkips,
      receiptVerdict: receipt.result.verdict, receiptExitCode: receipt.exitCode,
      cachedCount: receipt.result.cachedCount, flaky: receipt.result.flaky, quarantined: receipt.result.quarantined,
      outputPaths: artifacts.map(({ rel, outputPath }) => ({ rel, outputPath })),
    });
    // ---- the run itself: two ACTUAL files, natural exit, canonical composed env ----
    assert.equal(launched.length, 2, `exactly the two actual test-file attempts ran: ${facts}`);
    assert.deepEqual(spawnFacts.map((row) => row.command), [process.execPath, process.execPath],
      `both children are the pinned Node: ${facts}`);
    const spawnedFiles = spawnFacts.map((row) => row.file).sort();
    assert.deepEqual(spawnedFiles, [path.join(realProjectRoot, CHROMIUM_OPT_IN_FILE), path.join(realProjectRoot, HANDOFF_OPT_IN_FILE)].sort(),
      `the two ACTUAL project files are what ran, from the real project root: ${facts}`);
    assert.deepEqual(spawnFacts.map((row) => row.reporter), [true, true], `both children are TAP, as the parser reads them: ${facts}`);
    assert.deepEqual(spawnFacts.map((row) => row.realBrowser), ['0', '0'],
      `the certification gate is CLOSED in the composed child env: ${facts}`);
    assert.deepEqual(spawnFacts.map((row) => row.hermetic), ['1', '1'],
      `the canonical sandbox env is what the real children ran under: ${facts}`);
    assert.deepEqual(spawnFacts.map((row) => row.puppeteerCacheDir), [null, null],
      `no host Puppeteer cache is handed to a non-release child: ${facts}`);
    assert.deepEqual(spawnFacts.map((row) => row.reservation), [true, true],
      `the real broker ancestry is inherited, not replaced: ${facts}`);
    assert.deepEqual(childExits, [{ exitCode: 0, signal: null }, { exitCode: 0, signal: null }],
      `both real children exited naturally with 0 and no signal: ${facts}`);
    // The documented attempt facts of a file with no failing record: one attempt, exit
    // 0 / no signal, no timeout, cancel, exit-hang or post-test stall, and a clean,
    // terminal cleanup.
    const cleanAttempt = (rel) => ({
      rel, attempts: 1, exitCode: 0, signal: null,
      timedOut: false, cancelled: false, exitHang: false, postTestStall: false,
      cleanupOk: true, cleanupTerminal: true,
    });
    assert.deepEqual(attemptTruth.map(({ rel, attempts, exitCode, signal, timedOut, cancelled, exitHang, postTestStall, cleanupOk, cleanupTerminal }) =>
      ({ rel, attempts, exitCode, signal, timedOut, cancelled, exitHang, postTestStall, cleanupOk, cleanupTerminal })),
      [cleanAttempt(CHROMIUM_OPT_IN_FILE), cleanAttempt(HANDOFF_OPT_IN_FILE)],
      `each file ran exactly once and reached a clean natural terminal state: ${facts}`);
    // Verdict truthfulness: a file whose records are ALL skips is SKIPPED, a mixed file
    // is PASS -- either way the row keeps its terminal attempt's own verdict, so a
    // skipped declaration is never credited as an executed PASS.
    for (const truth of attemptTruth) {
      assert.equal(truth.rowVerdict, truth.verdict, `${truth.rel}: the row keeps its terminal attempt's own verdict: ${facts}`);
      assert.ok(truth.verdict === 'PASS' || truth.verdict === 'SKIPPED',
        `${truth.rel}: a file with no failing record is truthfully PASS (mixed) or SKIPPED (all gated): ${facts}`);
    }
    assert.equal(receipt.result.verdict, 'PASS', `the suite verdict is the real all-pass fact: ${facts}`);
    assert.equal(receipt.exitCode, 0, `the suite exit code is 0: ${facts}`);
    assert.equal(receipt.result.cachedCount, 0, `no row may be CACHED: ${facts}`);
    assert.deepEqual(receipt.result.flaky, [], `no row may be FLAKY: ${facts}`);
    assert.deepEqual(receipt.result.quarantined, [], `no row may be quarantined: ${facts}`);
    // ---- the two independent comparisons, each against a REAL observation ----
    assertReasonBearingOptInInventory(nativeSkips, 'native TAP output');
    assert.equal(receiptSkips.length, OPT_IN_DECLARATIONS.length, `the receipt carries exactly the gated skips and nothing else: ${facts}`);
    assertReasonBearingOptInInventory(receiptSkips, 'receipt.skips');
    // ---- what the skip means: only the 12 gated declarations were skipped, and the
    // gated bodies were never executed (node's own contract registers them and does
    // not run the callback), while every non-gated case in both real files passed.
    const executedGated = nativeRecords.filter((record) => optInNames.has(record.name) && record.skip === null);
    assert.deepEqual(executedGated, [], `a gated declaration is never an EXECUTED record: ${facts}`);
    const nonGatedNotPassing = nativeRecords.filter((record) => !optInNames.has(record.name) && (record.skip !== null || record.ok !== true));
    assert.deepEqual(nonGatedNotPassing, [], `every non-gated case still passes: ${facts}`);
    worldCleanupEligible = true;
  } finally {
    if (worldCleanupEligible) fs.rmSync(base, { recursive: true, force: true });
    else process.stderr.write(`[optin-skip-reason] private world retained at ${base}\n`);
  }
});
test('complete natural report with a retained live transport keeps receipt and registry recovery equal', async (t) => {
  await runRetainedReportTransport(t, true);
});
test('incomplete natural report with a retained live transport remains FAIL', async (t) => {
  await runRetainedReportTransport(t, false);
});
test('launcher registers before spawn, isolates descendants, heartbeats, and emits verdict JSON', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-contract-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const stopFile = path.join(root, 'STOP');
  // The SAME existing tier budget this cell already gives the file (and its process),
  // computed BEFORE the generated source so the child's own sanctioned condition wait
  // can use it. No new budget, policy or flag: one value, used twice.
  const fileTimeoutMs = fileTimeoutMsFor('tests-integration/fixture.test.js');
  // The repository's ONE sanctioned condition helper, resolved to an ABSOLUTE path by the
  // parent (the child may run with a different cwd). This is deliberately NOT a filesystem
  // watcher: this fixture keeps Node's DEFAULT test isolation, where fd 3 belongs to Node's own
  // test-worker IPC and an extra owned pipe cannot be attached to it.
  const waitForHelperPath = require.resolve('../tools/wait-for');
  const file = writeFixture(root, 'fixture.test.js', `
    const assert = require('node:assert/strict');
    const { execFileSync } = require('node:child_process');
    const fs = require('node:fs');
    const test = require('node:test');
    const { waitFor } = require(${JSON.stringify(waitForHelperPath)});
    fs.watch = () => { throw new Error('L2_DEFAULT_CONTROL_MUST_NOT_USE_FS_WATCH'); };
    test('fixture env reaches descendants and ambient secrets do not', async () => {
      assert.ok(process.env.HOME.includes('fixture-'));
      assert.ok(process.env.CTM_DATA_DIR);
      assert.ok(process.env.MEMDA_DATA_DIR);
      assert.equal(process.env.UNRELATED_AMBIENT_SECRET, undefined);
      const child = execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({home:process.env.HOME,secret:process.env.UNRELATED_AMBIENT_SECRET||null,ports:process.env.CTM_TEST_RESERVED_PORTS}))'], { encoding: 'utf8' });
      const parsed = JSON.parse(child);
      assert.equal(parsed.home, process.env.HOME);
      assert.equal(parsed.secret, null);
      assert.ok(parsed.ports);
      const stopFile = ${JSON.stringify(stopFile)};
      process.stdout.write('FIXTURE_READY\\n');
      // The EXISTING gate: READY is emitted at exactly this point, then the child waits on the
      // STOP file's own condition through the sanctioned helper, bounded by this file's own
      // existing tier budget.
      await waitFor(() => fs.existsSync(stopFile), { timeoutMs: ${fileTimeoutMs}, label: 'STOP' });
    });
  `);
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  let registeredBeforeSpawn = false;
  let heartbeatCount = 0;
  let registryHeartbeatCount = 0;
  let readyResolve;
  const readyPromise = new Promise((resolve) => { readyResolve = resolve; });
  let output = '';
  const realSpawn = require('node:child_process').spawn;
  const realHeartbeat = registry.heartbeat.bind(registry);
  registry.heartbeat = (...args) => {
    registryHeartbeatCount += 1;
    return realHeartbeat(...args);
  };
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 2, portStart: 44300, portEnd: 44310 }),
    registry,
    heartbeatIntervalMs: 5,
    spawnImpl(command, args, options) {
      registeredBeforeSpawn = registry.snapshot().children.some((row) => row.state === 'registered');
      const child = realSpawn(command, args, options);
      child.stdout?.on('data', (chunk) => {
        output += String(chunk);
        if (output.includes('FIXTURE_READY')) readyResolve();
      });
      return child;
    },
    onHeartbeat() { heartbeatCount += 1; },
  });

  let runState;
  try {
    const runPromise = launcher.runSuite({
      project: 'ctm',
      rootDir: root,
      runRoot,
      lane: 'integration',
      mode: 'development',
      files: [{ file, resources: ['filesystem', 'local-server'], portCount: 1 }],
      baseEnv: { PATH: process.env.PATH, UNRELATED_AMBIENT_SECRET: 'do-not-inherit' },
      fileTimeoutMs,
      processTimeoutMs: fileTimeoutMs + 250,
      tree: 'a'.repeat(40),
      artifactDigest: 'b'.repeat(64),
      planPath: path.join(root, 'tests', '.results', 'plan-123-456.json'),
    });
    runState = runPromise.then(
      (result) => ({ result, error: null }),
      (error) => ({ result: null, error }),
    );
    const readyOrFinished = await Promise.race([
      readyPromise.then(() => ({ ready: true })),
      runState.then((state) => ({ ready: false, ...state })),
    ]);
    assert.equal(readyOrFinished.ready, true, readyOrFinished.error?.stack || JSON.stringify(readyOrFinished.result));
    assert.match(output, /FIXTURE_READY/);
    assert.equal(registry.snapshot().children[0]?.state, 'running');
    const heartbeatCountBeforeTick = heartbeatCount;
    const registryHeartbeatCountBeforeTick = registryHeartbeatCount;
    t.mock.timers.tick(5);
    assert.equal(heartbeatCount, heartbeatCountBeforeTick + 1);
    assert.equal(registryHeartbeatCount, registryHeartbeatCountBeforeTick + 1);
    fs.writeFileSync(stopFile, 'STOP');
    const result = await runState.then((state) => {
      if (state.error) throw state.error;
      return state.result;
    });
    assert.equal(registeredBeforeSpawn, true);
    assert.equal(result.verdict, 'PASS', JSON.stringify(result.tests[0], null, 2));
    assert.equal(result.tests.length, 1);
    assert.equal(result.tests[0].attempts.length, 1);
    assert.equal(result.resources.leases.length, 1);
    // A receipt's planPath is exactly the plan the caller
    // (tools/test-gate.sh's --plan) threaded through -- present as a schema field,
    // not merely accepted and dropped.
    assert.equal(result.planPath, path.join(root, 'tests', '.results', 'plan-123-456.json'));
    assert.equal(validateTestResult(result).ok, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(result.resultPath, 'utf8')).verdict, 'PASS');
    assert.equal(JSON.parse(fs.readFileSync(result.resultPath, 'utf8')).planPath, result.planPath);
    const childRows = registry.snapshot().children;
    assert.equal(childRows.length, 1);
    assert.equal(childRows[0].state, 'finished');
    assert.equal(childRows[0].cleanup.ok, true);
  } finally {
    if (!fs.existsSync(stopFile)) fs.writeFileSync(stopFile, 'STOP');
    if (runState) await runState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('bounded cancellation returns a terminal cleanup receipt', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-timeout-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const file = writeFixture(root, 'hang.test.js', `
    const test = require('node:test');
    test('hangs', async () => { await new Promise(() => {}); });
  `);
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
    registry,
    heartbeatIntervalMs: 5,
    cancelGraceMs: 20, /* timing-keep: one-sided; the hanging test never ends on its own */
  });
  try {
    const result = await launcher.runSuite({
      project: 'memda', rootDir: root, runRoot, lane: 'integration', mode: 'release',
      files: [{ file, resources: ['pure'] }], baseEnv: { PATH: process.env.PATH },
      fileTimeoutMs: 600_000, processTimeoutMs: 40, /* timing-keep: one-sided; the hanging test never ends, so the 40 ms kill is the only exit */
      tree: 'c'.repeat(40), artifactDigest: 'd'.repeat(64),
    });
    assert.equal(result.verdict, 'FAIL');
    assert.equal(result.tests[0].attempts.length, 1);
    assert.equal(result.tests[0].attempts[0].timedOut, true);
    // No --plan given (no planPath on runSuite's options) -> the
    // receipt's planPath is explicit null, never `undefined` (undefined would
    // fail the RESULT_KEYS hasOwn check in validateTestResult).
    assert.equal(result.planPath, null);
    assert.equal(validateTestResult(result).ok, true);
    const row = registry.snapshot().children[0];
    assert.equal(row.state, 'finished');
    assert.equal(row.cleanup.terminal, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
// The lease wait must NEVER be aborted by
// processTimeoutMs alone -- only the caller's own cancellation signal does
// that. A broker wait that outlives processTimeoutMs must simply keep
// waiting (host load is not a file-timeout FAIL), and the file itself is
// never even spawned yet, so armProcessTimeout('timeout', ...) -- which only
// starts once spawned -- has nothing to time out.
test('fix round 2: processTimeoutMs alone never aborts a pending lease wait', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-lease-wait-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const file = writeFixture(root, 'pass.test.js', "require('node:test')('passes', () => {});\n");
  const broker = makeManualBroker();
  const scheduler = new TestResourceScheduler({ maxConcurrent: 1, slotBroker: broker });
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  const launcher = new TestProcessLauncher({ scheduler, registry, heartbeatIntervalMs: 5 });
  try {
    const resultPromise = launcher.runSuite({
      project: 'memda', rootDir: root, runRoot, lane: 'integration', mode: 'release',
      files: [{ file, resources: ['pure'] }], baseEnv: { PATH: process.env.PATH },
      processTimeoutMs: 15_000, /* timing-keep: the trivial child gets a fresh 15 s after spawn; see below */
      tree: 'e'.repeat(40), artifactDigest: 'f'.repeat(64),
    });
    // Wait past processTimeoutMs=15000 while the fake broker is still
    // ungranted, so the LEASE WAIT itself (not yet spawned) outlives that
    // budget. If processTimeoutMs could abort a pending lease wait, its timer
    // (armed before this one, and shorter) would fire first on this same event
    // loop however loaded the host is, and resultPromise would already have
    // failed. Once granted, armProcessTimeout('timeout', processTimeoutMs)
    // starts a FRESH 15000ms clock at spawn time -- ample for the trivial
    // fixture on a loaded host, so a PASS here is unambiguous: the budget
    // consumed by the wait was NOT deducted from the spawned child's own clock.
    await new Promise((resolve) => { setTimeout(resolve, 15_500); }); /* timing-keep: ordering, not load: a 15 s timer armed at runSuite start always fires before this later, longer one */
    broker.grant();
    const result = await resultPromise;
    assert.equal(result.verdict, 'PASS');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('fix round 2: the caller\'s own cancellation signal still aborts a pending lease wait', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-lease-abort-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const file = writeFixture(root, 'pass.test.js', "require('node:test')('passes', () => {});\n");
  const broker = makeManualBroker(); // never granted
  const scheduler = new TestResourceScheduler({ maxConcurrent: 1, slotBroker: broker });
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  const launcher = new TestProcessLauncher({ scheduler, registry, heartbeatIntervalMs: 5 });
  const controller = new AbortController();
  try {
    const resultPromise = launcher.runSuite({
      project: 'memda', rootDir: root, runRoot, lane: 'integration', mode: 'release',
      files: [{ file, resources: ['pure'] }], baseEnv: { PATH: process.env.PATH },
      tree: 'e'.repeat(40), artifactDigest: 'f'.repeat(64),
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(resultPromise, (error) => error.name === 'AbortError');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
// A rejected host admission must cancel and drain every sibling attempt before
// runSuite returns: otherwise a failed lane leaves test children alive and keeps consuming
// broker slots while later lanes wait behind it.
test('admission rejection aborts queued siblings and drains its already-spawned child', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-admission-drain-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const files = ['a-held.test.js', 'b-admission.test.js', 'c-queued.test.js']
    .map((name) => writeFixture(root, name, "require('node:test')('fixture', () => {});\n"));
  let heldChild;
  let resolveHeldSpawn;
  const heldSpawned = new Promise((resolve) => { resolveHeldSpawn = resolve; });
  let queuedAbortCount = 0;
  let acquireCount = 0;
  const broker = {
    held: () => 0,
    acquire({ signal } = {}) {
      acquireCount += 1;
      if (acquireCount === 1) return Promise.resolve({ slot: 0, ports: { start: 42000, end: 42063 }, release: () => true });
      if (acquireCount === 2) return heldSpawned.then(() => {
        const error = new Error('host admission timed out');
        error.code = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
        throw error;
      });
      return new Promise((resolve, reject) => {
        const abort = () => {
          queuedAbortCount += 1;
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      });
    },
  };
  const scheduler = new TestResourceScheduler({ maxConcurrent: 3, slotBroker: broker });
  const launcher = new TestProcessLauncher({
    scheduler,
    registry: new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') }),
    heartbeatIntervalMs: 5,
    reportGraceMs: 100, /* timing-keep: one-sided; the fake held child never exits */
    cancelGraceMs: 1, /* timing-keep: one-sided; the fake held child never exits */
    spawnImpl: () => {
      heldChild = makeHangingChild(990_001);
      resolveHeldSpawn();
      return heldChild;
    },
    execFileImpl: makeCpuExecFile({ 990001: 0 }),
    sampleIdleCoresImpl: async () => 9,
    loadavgImpl: () => [0, 0, 0], // the host load half of the starved test is injected too
  });
  try {
    let admissionError;
    await assert.rejects(
      launcher.runSuite({
        project: 'ctm', rootDir: root, runRoot, lane: 'unit', mode: 'release',
        files: files.map((file) => ({ file, resources: ['pure'] })), baseEnv: { PATH: process.env.PATH },
        tree: 'a'.repeat(40), artifactDigest: 'b'.repeat(64),
      }),
      (error) => { admissionError = error; return error.code === 'TEST_RESOURCE_ADMISSION_TIMEOUT'; },
    );
    assert.equal(queuedAbortCount, 1, 'the queued broker wait receives the internal suite abort');
    assert.equal(heldChild.signalCode, 'SIGTERM', 'the already-spawned child exits before the admission error escapes');
    assert.equal(scheduler.snapshot().active.length, 0, 'all in-process reservations drain before runSuite rejects');
    assert.equal(admissionError.receipt.verdict, 'FAIL');
    assert.equal(admissionError.receipt.admissionFailure.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
    assert.ok(admissionError.receipt.neverStarted.some((file) => file.endsWith('c-queued.test.js')));
    assert.ok(
      admissionError.receipt.startedIncomplete.some((file) => file.endsWith('a-held.test.js'))
        || admissionError.receipt.tests.some((row) => row.file.endsWith('a-held.test.js')),
      `spawned held contract must be represented: ${JSON.stringify(admissionError.receipt)}`,
    );
    assert.equal(admissionError.receipt.neverStarted.some((file) => file.endsWith('a-held.test.js')), false);
    assert.deepEqual(admissionError.receipt.flaky, [], 'admission is never classified as flaky');
    assert.equal(fs.existsSync(admissionError.resultPath), true, 'partial receipt is persisted before the admission error escapes');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
